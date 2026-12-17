import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  Bell,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  FileCheck2,
  Pin,
  Plus,
  Terminal,
  X,
} from "lucide-react";
import { api } from "../api";
import { getEnabledEngines } from "../lib/aiEngine";
import {
  classifyFloatingBallSession,
  floatingBallRowPresentation,
  formatElapsedCompact,
  formatResetClock,
  resolveFloatingBallCollapsedTone,
  sortFloatingBallSessions,
} from "../lib/floatingBallUtils";
import {
  classifyT3ContextStatus,
  DEFAULT_T3_CONTEXT_THRESHOLDS,
  evaluateRedlineContextAlerts,
  formatContextTokensCompact,
  resolveT3ContextThresholds,
  type T3ContextThresholdConfig,
} from "../lib/t3codeUtils";
import type { AiEngine, FloatingBallDisplayMode } from "../types";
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
  isStickyIssue?: boolean;
  needsReply?: boolean;
  updatedAt: string | null;
  startedAt?: string | null;
  latestRunId?: string | null;
  failureClass?: string | null;
  failureMessage?: string | null;
  resetAt?: string | null;
  engine: "claude" | "agy" | "t3";
  t3Provider?: string;
  activeProviderThreadId?: string | null;
  contextUsedTokens?: number | null;
  contextMaxTokens?: number | null;
}

function t3ShortBadge(provider?: string): string {
  switch (provider) {
    case "antigravity":
      return "T3·AGY";
    case "claudeAgent":
    case "claude":
      return "T3·CC";
    case "codex":
      return "T3·CDX";
    default:
      return "T3";
  }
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

function normalizeMaxItems(v: number): number {
  if (!Number.isFinite(v) || v < 0) return 4;
  if (v === 0) return 0;
  return Math.min(20, Math.max(1, Math.round(v)));
}

export function FloatingBallPage() {
  const [hovered, setHovered] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [displayMode, setDisplayMode] = useState<FloatingBallDisplayMode>("active");
  const [maxItems, setMaxItems] = useState<number>(4);
  const [showT3, setShowT3] = useState<boolean>(true);
  const showT3Ref = useRef<boolean>(true);
  const [enabledEngines, setEnabledEngines] = useState<AiEngine[]>([
    "claude",
    "agy",
    "t3",
  ]);
  const enabledEnginesRef = useRef<AiEngine[]>(["claude", "agy", "t3"]);
  const [listExpanded, setListExpanded] = useState(false);
  const pollReqIdRef = useRef(0);
  const mountedAtMsRef = useRef<number>(Date.now());
  const notifiedTerminalKeysRef = useRef<Set<string>>(new Set());
  const notifiedResetRunKeysRef = useRef<Set<string>>(new Set());
  const contextMenuOpenRef = useRef(false);
  const [clockNowMs, setClockNowMs] = useState<number>(() => Date.now());
  const enabledEnginesKey = enabledEngines.join(",");
  const lastAutoModeRef = useRef<"active" | "hover">("active");
  const [edge, setEdge] = useState<DockEdge>("right");
  const [mainVisible, setMainVisible] = useState(true);
  const [liveCount, setLiveCount] = useState(0);
  const [workingCount, setWorkingCount] = useState(0);
  const [hiddenCount, setHiddenCount] = useState(0);
  const [globalHiddenCount, setGlobalHiddenCount] = useState(0);
  const [notableSessions, setNotableSessions] = useState<NotableBallSession[]>([]);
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
      .getFloatingBallShowT3()
      .then((enabled) => {
        if (!active) return;
        const val = Boolean(enabled);
        showT3Ref.current = val;
        setShowT3(val);
      })
      .catch(() => {});
    api
      .getSettings()
      .then((s) => {
        if (!active) return;
        const cfg = resolveT3ContextThresholds(s);
        contextConfigRef.current = cfg;
        setContextConfig(cfg);
        const eng = getEnabledEngines(s);
        enabledEnginesRef.current = eng;
        setEnabledEngines(eng);
      })
      .catch(() => {});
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
    let unMax: (() => void) | null = null;
    let unShowT3: (() => void) | null = null;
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
      const val = Boolean(ev.payload);
      showT3Ref.current = val;
      setShowT3(val);
    })
      .then((fn) => {
        if (!active) fn();
        else unShowT3 = fn;
      })
      .catch(() => {});
    listen("settings-changed", () => {
      api
        .getSettings()
        .then((s) => {
          if (!active) return;
          const cfg = resolveT3ContextThresholds(s);
          contextConfigRef.current = cfg;
          setContextConfig(cfg);
          const eng = getEnabledEngines(s);
          enabledEnginesRef.current = eng;
          setEnabledEngines(eng);
        })
        .catch(() => {});
    })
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
      if (unMax) unMax();
      if (unShowT3) unShowT3();
      if (unSettings) unSettings();
    };
  }, []);

  // Poll & listen for live / blocked / completion status indicator
  useEffect(() => {
    let active = true;
    let pulseTimer: number | null = null;
    let pollTimer: number | null = null;
    let eventCoalesceTimer: number | null = null;
    const scheduleNextPoll = (hasLiveActive: boolean) => {
      if (!active) return;
      if (pollTimer !== null) window.clearTimeout(pollTimer);
      // OS notify watcher pushes bounded real-time changes (<=1.2s); fallback poll catches silent PID exit
      pollTimer = window.setTimeout(refreshStatus, hasLiveActive ? 6000 : 45000);
    };
    const refreshStatus = () => {
      if (pollTimer !== null) {
        window.clearTimeout(pollTimer);
        pollTimer = null;
      }
      const reqId = ++pollReqIdRef.current;
      const engSet = new Set<AiEngine>(enabledEnginesRef.current);
      const claudeEnabled = engSet.has("claude");
      const agyEnabled = engSet.has("agy");
      const t3Enabled = showT3Ref.current && engSet.has("t3");

      Promise.all([
        claudeEnabled || agyEnabled
          ? api.getAgentStealthOverview().catch(() => null)
          : Promise.resolve(null),
        t3Enabled
          ? api.getT3FloatingBallSnapshot().catch(() => null)
          : Promise.resolve(null),
      ])
        .then(([ov, t3Snap]) => {
          if (!active || reqId !== pollReqIdRef.current) return;
          const hostedSet = new Set(
            (t3Snap?.hostedNativeIds ?? []).map((id) => id.toLowerCase())
          );

          // Exact deduplication + honor enabledAiEngines toggles
          const claudeVisible =
            claudeEnabled && ov
              ? ov.visibleAgents.filter((a) => {
                  if (hostedSet.size === 0) return true;
                  const sid = a.sessionId?.toLowerCase();
                  if (sid && hostedSet.has(sid)) return false;
                  if (hostedSet.has(a.id.toLowerCase())) return false;
                  return true;
                })
              : [];
          const agyList =
            agyEnabled && ov
              ? (ov.agySessions ?? []).filter(
                  (s) => !hostedSet.has(s.id.toLowerCase())
                )
              : [];
          const t3Sessions = t3Enabled ? (t3Snap?.sessions ?? []) : [];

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

          setLiveCount(claudeLive + agyLiveCount + t3LiveCount);
          setWorkingCount(claudeWorking + agyWorkingCount + t3WorkingCount);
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
              isStickyIssue: Boolean(t.isStickyIssue),
              needsReply: Boolean(t.needsReply),
              updatedAt: t.updatedAt,
              startedAt: t.startedAt ?? null,
              latestRunId: t.latestRunId ?? null,
              failureClass: t.failureClass ?? null,
              failureMessage: t.failureMessage ?? null,
              resetAt: t.resetAt ?? null,
              engine: "t3" as const,
              t3Provider: t.provider,
              activeProviderThreadId: t.activeProviderThreadId ?? null,
              contextUsedTokens: t.contextUsedTokens ?? null,
              contextMaxTokens: t.contextMaxTokens ?? null,
            })),
          ];
          setNotableSessions(sortFloatingBallSessions(mergedNotable));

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
                    "反重力等待你的确认",
                    `会话「${title}」已暂停等待输入或审批，点击悬浮球可一键 agy -r 接管`
                  )
                  .catch(() => {});
              }
            } else if (prev === "working" && eff === "idle") {
              anyJustDone = true;
              if (notifyOn) {
                api
                  .sendDesktopNotification(
                    "反重力任务已完成",
                    `会话「${title}」已完成本轮执行`
                  )
                  .catch(() => {});
              }
            }
          }

          for (const t of t3Sessions) {
            const key = `t3:${t.threadId}`;
            const eff = t.isLive && t.state === "blocked" ? "live_blocked" : t.state;
            nextMap.set(key, eff);
            if (!initializedPollRef.current) continue;
            const prev = prevMap.get(key);
            const title = t.title || t.projectTitle;
            const wasActive = prev === "working" || prev === "live_blocked";
            const updatedMs = t.updatedAt ? Date.parse(t.updatedAt) : NaN;
            // Short-run / instant-failure fallback: if a fresh terminal unread event arrived
            // after this floating ball mounted, notify even if we never caught its `working` poll.
            const isFreshUnseenTerminal =
              prev === undefined &&
              t.isUnread &&
              Number.isFinite(updatedMs) &&
              updatedMs >= mountedAtMsRef.current - 5_000;
            const terminalNotifyKey = `${key}:${t.latestRunId || t.updatedAt}:${eff}`;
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
                      ? `会话「${title}」已触发额度受限（预计 ${resetInfo.clockText} 恢复），将常驻悬浮窗提醒`
                      : `会话「${title}」已触发额度受限，将常驻悬浮窗提醒直至解决`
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
                      ? `会话「${title}」失败：${t.failureMessage}`
                      : `会话「${title}」执行失败，点击悬浮球可一键查看报错`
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
                    `会话「${title}」已中断，点击悬浮球可一键查看现场`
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
            if (pulseTimer !== null) window.clearTimeout(pulseTimer);
            pulseTimer = window.setTimeout(() => {
              if (active) setRecentCompletedPulse(false);
            }, 12000);
          }

          const hasLiveActive =
            claudeVisible.some(
              (a) => a.isLive && (a.state === "working" || a.state === "blocked")
            ) ||
            agyList.some(
              (s) => s.isLive && (s.state === "working" || s.state === "blocked")
            ) ||
            t3Sessions.some(
              (t) => t.isLive && (t.state === "working" || t.state === "blocked")
            );
          scheduleNextPoll(hasLiveActive);
        })
        .catch(() => {
          scheduleNextPoll(false);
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
    refreshStatus();
    let unStealth: (() => void) | null = null;
    let unT3: (() => void) | null = null;
    listen("agent-stealth-changed", triggerCoalescedRefresh)
      .then((fn) => {
        if (!active) fn();
        else unStealth = fn;
      })
      .catch(() => {});
    listen("t3-state-changed", triggerCoalescedRefresh)
      .then((fn) => {
        if (!active) fn();
        else unT3 = fn;
      })
      .catch(() => {});

    return () => {
      active = false;
      if (pollTimer !== null) window.clearTimeout(pollTimer);
      if (pulseTimer !== null) window.clearTimeout(pulseTimer);
      if (eventCoalesceTimer !== null) window.clearTimeout(eventCoalesceTimer);
      if (unStealth) unStealth();
      if (unT3) unT3();
    };
  }, [showT3, enabledEnginesKey]);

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
    }
  }, [notableSessions, clockNowMs]);

  const markSessionsReadOptimistic = (ids: string[]) => {
    if (ids.length === 0) return;
    pollReqIdRef.current += 1;
    const idSet = new Set(ids.map((x) => x.toLowerCase()));
    setNotableSessions((prev) =>
      prev
        .map((s) =>
          idSet.has(s.markReadId.toLowerCase()) ? { ...s, isUnread: false } : s
        )
        .filter(
          (s) =>
            Boolean(s.isUnread) ||
            Boolean(s.isStickyIssue) ||
            (s.isLive && (s.state === "working" || s.state === "blocked"))
        )
    );
    api.markAgentSessionsRead(ids).catch(() => {});
  };

  const markAllSessionsReadOptimistic = () => {
    pollReqIdRef.current += 1;
    setNotableSessions((prev) =>
      prev
        .map((s) => ({ ...s, isUnread: false }))
        .filter(
          (s) =>
            Boolean(s.isStickyIssue) ||
            (s.isLive && (s.state === "working" || s.state === "blocked"))
        )
    );
    api.markAllAgentSessionsRead().catch(() => {});
  };

  const dismissStickyIssueOptimistic = (s: NotableBallSession) => {
    pollReqIdRef.current += 1;
    setNotableSessions((prev) =>
      prev.filter((item) => !(item.engine === s.engine && item.id === s.id))
    );
    api
      .markAgentSessionsRead([`t3-dismiss:${s.id}`, s.markReadId])
      .catch(() => {});
  };

  const sortedNotable = sortFloatingBallSessions(notableSessions, clockNowMs);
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
  const unreadDoneCount = sortedNotable.filter((a) => Boolean(a.isUnread)).length;
  const canToggleExpand = maxItems > 0 && sortedNotable.length > maxItems;
  const visibleSessions =
    maxItems === 0 || listExpanded
      ? sortedNotable
      : sortedNotable.slice(0, maxItems);
  const overflowCount = Math.max(0, sortedNotable.length - visibleSessions.length);

  // Auto-reset inline expansion when count drops back within default limit,
  // or when leaving hover in "hover" display mode.
  useEffect(() => {
    if (listExpanded && (!canToggleExpand || (displayMode === "hover" && !hovered))) {
      setListExpanded(false);
    }
  }, [listExpanded, canToggleExpand, displayMode, hovered]);

  const shouldStayExpanded =
    displayMode === "always" ||
    (displayMode === "active" && notableSessions.length > 0);
  const expanded = shouldStayExpanded || hovered || dragging;

  const hasFooterBar = canToggleExpand || unreadDoneCount >= 2;

  // Keep native floating window size synchronized with expanded state & visible row count
  useEffect(() => {
    if (dragging) return;
    const rows =
      expanded && visibleSessions.length > 0
        ? Math.min(visibleSessions.length, 10) + (hasFooterBar ? 1 : 0)
        : 0;
    api
      .setFloatingBallExpanded(expanded, rows)
      .then((e) => setEdge(toDockEdge(e)))
      .catch(() => {});
  }, [expanded, visibleSessions.length, hasFooterBar, dragging]);

  const clearCollapseTimer = () => {
    if (collapseTimerRef.current !== null) {
      window.clearTimeout(collapseTimerRef.current);
      collapseTimerRef.current = null;
    }
  };

  const expandDock = () => {
    clearCollapseTimer();
    setHovered(true);
  };

  const scheduleCollapseDock = () => {
    clearCollapseTimer();
    if (draggingRef.current || contextMenuOpenRef.current) return;
    collapseTimerRef.current = window.setTimeout(() => {
      if (draggingRef.current || contextMenuOpenRef.current) return;
      setHovered(false);
    }, 220);
  };

  const handleToggleAlwaysPin = () => {
    const next: FloatingBallDisplayMode =
      displayMode === "always" ? lastAutoModeRef.current : "always";
    setDisplayMode(next);
    api.setFloatingBallDisplayMode(next).catch(() => {});
  };

  /**
   * Reliable Pointer-Capture manual window drag:
   * - Movement < 5px => crisp single click
   * - Movement >= 5px => smooth rAF screen-coordinate move anywhere across desktop;
   *   on release Rust decides whether to dock (<=32px of left/right/top) or stay "free" always-on-top.
   */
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
      ? `${gradDir} from-amber-400 to-orange-400 shadow-[0_0_10px_rgba(251,191,36,0.9)]`
      : collapsedIndicator.tone === "rate_limit_ready"
      ? `${gradDir} from-emerald-400 to-lime-300 shadow-[0_0_10px_rgba(52,211,153,0.95)]`
      : collapsedIndicator.tone === "error"
      ? `${gradDir} from-red-500 to-rose-500 shadow-[0_0_10px_rgba(239,68,68,0.95)]`
      : collapsedIndicator.tone === "rate_limited"
      ? `${gradDir} from-fuchsia-400 to-purple-400 shadow-[0_0_10px_rgba(232,121,249,0.9)]`
      : collapsedIndicator.tone === "needs_reply"
      ? `${gradDir} from-orange-400 to-amber-300 shadow-[0_0_10px_rgba(251,146,60,0.9)]`
      : collapsedIndicator.tone === "unread"
      ? `${gradDir} from-rose-400 to-pink-400 shadow-[0_0_10px_rgba(251,113,133,0.9)]`
      : collapsedIndicator.tone === "done_pulse"
      ? `${gradDir} from-emerald-400 to-teal-300 shadow-[0_0_10px_rgba(52,211,153,0.9)]`
      : collapsedIndicator.tone === "live"
      ? `${gradDir} from-sky-400 to-emerald-400 shadow-[0_0_8px_rgba(56,189,248,0.8)]`
      : collapsedIndicator.tone === "stealth"
      ? `${gradDir} from-violet-400 to-indigo-400 shadow-[0_0_8px_rgba(167,139,250,0.75)]`
      : `${gradDir} from-amber-300/90 to-slate-300/65 shadow-[0_0_6px_rgba(245,158,11,0.5)]`;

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

  const statusDot =
    collapsedIndicator.tone === "blocked" ? (
      <span
        data-testid="floating-ball-blocked-dot"
        className="absolute -top-0.5 -right-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-amber-500 px-0.5 font-mono text-[9px] font-bold text-slate-950 shadow-[0_0_8px_#f59e0b]"
      >
        {collapsedIndicator.badgeCount}
      </span>
    ) : collapsedIndicator.tone === "rate_limit_ready" ? (
      <span
        data-testid="floating-ball-reset-ready-dot"
        className="absolute -top-0.5 -right-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-emerald-400 px-0.5 font-mono text-[9px] font-bold text-slate-950 shadow-[0_0_8px_#10b981]"
      >
        {collapsedIndicator.badgeCount}
      </span>
    ) : collapsedIndicator.tone === "error" ? (
      <span
        data-testid="floating-ball-error-dot"
        className="absolute -top-0.5 -right-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-red-500 px-0.5 font-mono text-[9px] font-bold text-white shadow-[0_0_8px_#ef4444]"
      >
        {collapsedIndicator.badgeCount}
      </span>
    ) : collapsedIndicator.tone === "rate_limited" ? (
      <span
        data-testid="floating-ball-limited-dot"
        className="absolute -top-0.5 -right-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-fuchsia-500 px-0.5 font-mono text-[9px] font-bold text-white shadow-[0_0_8px_#d946ef]"
      >
        {collapsedIndicator.badgeCount}
      </span>
    ) : collapsedIndicator.tone === "needs_reply" ? (
      <span
        data-testid="floating-ball-reply-dot"
        className="absolute -top-0.5 -right-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-orange-400 px-0.5 font-mono text-[9px] font-bold text-slate-950 shadow-[0_0_8px_#fb923c]"
      >
        {collapsedIndicator.badgeCount}
      </span>
    ) : collapsedIndicator.tone === "unread" ? (
      <span
        data-testid="floating-ball-unread-dot"
        className="absolute -top-0.5 -right-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-rose-500 px-0.5 font-mono text-[9px] font-bold text-white shadow-[0_0_8px_#f43f5e]"
      >
        {collapsedIndicator.badgeCount}
      </span>
    ) : collapsedIndicator.tone === "done_pulse" ? (
      <span
        data-testid="floating-ball-done-dot"
        className="absolute top-0.5 right-0.5 flex h-2.5 w-2.5 items-center justify-center"
      >
        <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-400 shadow-[0_0_8px_#10b981]" />
      </span>
    ) : collapsedIndicator.tone === "live" ? (
      <span
        data-testid="floating-ball-live-dot"
        className="absolute top-0.5 right-0.5 flex h-2 w-2 items-center justify-center"
      >
        <span
          className={`relative inline-flex h-1.5 w-1.5 rounded-full bg-sky-400 ${
            workingCount > 0 ? "shadow-[0_0_8px_#38bdf8]" : "shadow-[0_0_5px_#38bdf8]"
          }`}
        />
      </span>
    ) : collapsedIndicator.tone === "stealth" ? (
      <span
        data-testid="floating-ball-stealth-dot"
        className="absolute top-0.5 right-0.5 h-1.5 w-1.5 rounded-full bg-violet-400 shadow-[0_0_5px_#a78bfa]"
      />
    ) : null;

  return (
    <div
      data-testid="floating-ball-root"
      data-expanded={expanded ? "1" : "0"}
      data-edge={edge}
      onMouseEnter={expandDock}
      onMouseLeave={scheduleCollapseDock}
      onContextMenu={handleContextMenu}
      className={`flex h-screen w-screen select-none bg-transparent ${containerAlign}`}
    >
      {!expanded && edge === "free" ? (
        /* Collapsed Free-Floating State: single compact 44x44 Obsidian Glass Circular Orb */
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
          className={`relative ml-1 flex h-11 w-11 cursor-grab items-center justify-center rounded-full border bg-[radial-gradient(circle_at_30%_25%,#222836_0%,#0d111a_68%,#07090f_100%)] shadow-[inset_0_1px_0_rgba(255,255,255,0.22)] transition-all duration-200 hover:opacity-100 active:scale-95 active:cursor-grabbing focus:outline-none ${
            collapsedIndicator.tone === "blocked"
              ? "border-amber-400/85 ring-2 ring-amber-400/35 opacity-100"
              : collapsedIndicator.tone === "rate_limit_ready"
              ? "border-emerald-400/90 ring-2 ring-emerald-400/40 opacity-100"
              : collapsedIndicator.tone === "error"
              ? "border-red-500/90 ring-2 ring-red-500/40 opacity-100"
              : collapsedIndicator.tone === "rate_limited"
              ? "border-fuchsia-400/85 ring-2 ring-fuchsia-400/35 opacity-100"
              : collapsedIndicator.tone === "needs_reply"
              ? "border-orange-400/85 ring-2 ring-orange-400/35 opacity-100"
              : collapsedIndicator.tone === "unread"
              ? "border-rose-400/85 ring-2 ring-rose-400/35 opacity-100"
              : collapsedIndicator.tone === "done_pulse"
              ? "border-emerald-400/80 ring-2 ring-emerald-400/30 opacity-100"
              : mainVisible
              ? "border-slate-500/55 opacity-92"
              : "border-slate-400/55 opacity-100"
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
              <span
                className={`relative inline-flex h-2 w-2 rounded-full border border-[#0d111a] bg-sky-400 ${
                  workingCount > 0 ? "shadow-[0_0_8px_#38bdf8]" : "shadow-[0_0_5px_#38bdf8]"
                }`}
              />
            </span>
          ) : hiddenCount > 0 ? (
            <span
              data-testid="floating-ball-stealth-dot"
              className="absolute top-0.5 right-0.5 h-2 w-2 rounded-full border border-[#0d111a] bg-violet-400 shadow-[0_0_6px_#a78bfa]"
            />
          ) : null}
        </button>
      ) : !expanded ? (
        /* Collapsed Edge-Docked State: whisper-thin 9px obsidian edge fin */
        <button
          type="button"
          data-testid="floating-edge-handle"
          onPointerDown={(e) =>
            startDragOrClick(e, () => {
              api.toggleMainWindow().catch(() => {});
            })
          }
          title="移入展开快捷胶囊 · 单击唤起主界面 · 拖离边缘变为单图标悬浮球"
          aria-label="AI 项目管理器 贴边悬浮条"
          className={`flex cursor-pointer items-center justify-center overflow-hidden border border-slate-500/55 bg-[#0d111a] transition-colors duration-200 hover:border-slate-300/60 focus:outline-none ${
            edge === "top"
              ? "h-[9px] w-12 rounded-b-full border-t-0"
              : edge === "left"
              ? "h-12 w-[9px] rounded-r-full border-l-0"
              : "h-12 w-[9px] rounded-l-full border-r-0"
          }`}
        >
          <span
            data-testid="floating-edge-filament"
            className={`rounded-full ${
              edge === "top" ? "h-[2.5px] w-5" : "h-5 w-[2.5px]"
            } ${filamentClass}`}
          />
        </button>
      ) : (
        /* Expanded Obsidian Glass Dock (+ quick-attach list when blocked/working sessions exist) */
        <div
          data-testid="floating-dock-pill"
          data-display-mode={displayMode}
          onPointerDown={(e) => {
            if ((e.target as HTMLElement).closest("button")) return;
            startDragOrClick(e);
          }}
          className={`flex max-h-[calc(100vh-8px)] flex-col border bg-[#0d111a]/98 shadow-[inset_0_1px_0_rgba(255,255,255,0.16)] transition-colors duration-200 ${
            visibleSessions.length > 0
              ? "w-[270px] rounded-2xl p-2"
              : "h-[44px] justify-center rounded-full px-2"
          } ${
            hovered || blockedCount > 0 || unreadDoneCount > 0
              ? "border-slate-400/45"
              : "border-slate-500/38"
          } ${pillMargin}`}
        >
          <div className="flex items-center justify-between gap-1.5">
            <div className="flex items-center gap-1">
              {/* Primary Emblem Button: click toggles main window; drag moves freely or docks */}
              <button
                type="button"
                data-testid="floating-ball-btn"
                data-main-visible={mainVisible ? "1" : "0"}
                onPointerDown={(e) =>
                  startDragOrClick(e, () => {
                    api.toggleMainWindow().catch(() => {});
                  })
                }
                title="单击唤起/收起主界面 · 按住拖动可自由定位或贴边收纳"
                aria-label="唤起或收起 AI 项目管理器主界面"
                className="relative flex h-8 w-8 cursor-grab items-center justify-center rounded-full bg-white/[0.09] transition hover:bg-white/[0.16] active:scale-95 active:cursor-grabbing focus:outline-none"
              >
                <BrandGlyph className="h-[19px] w-[19px]" />
                {statusDot}
              </button>

              <span className="h-4 w-px bg-white/12" />

              {/* Quick Capture (+) */}
              <button
                type="button"
                data-testid="floating-ball-capture-btn"
                onClick={() => api.floatingBallQuickCapture().catch(() => {})}
                title="快速记待改 (Ctrl+Shift+N)"
                aria-label="快速记待改"
                className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-slate-300 transition hover:bg-white/10 hover:text-white active:scale-95 focus:outline-none"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>

              {/* 1-Click Stealth Toggle */}
              <button
                type="button"
                data-testid="floating-ball-stealth-btn"
                onClick={() => api.floatingBallToggleStealth().catch(() => {})}
                title={
                  globalHiddenCount > 0
                    ? `一键恢复会话 (${globalHiddenCount} 条 · Alt+Shift+H)`
                    : "开启一键隐身 (Alt+Shift+H)"
                }
                aria-label="一键切换 Agent 隐身"
                className={`flex h-7 w-7 cursor-pointer items-center justify-center rounded-full transition active:scale-95 focus:outline-none ${
                  globalHiddenCount > 0
                    ? "bg-violet-500/20 text-violet-300 hover:bg-violet-500/30"
                    : "text-slate-300 hover:bg-white/10 hover:text-white"
                }`}
              >
                {globalHiddenCount > 0 ? (
                  <Eye className="h-3.5 w-3.5" />
                ) : (
                  <EyeOff className="h-3.5 w-3.5" />
                )}
              </button>

              {/* Always-Expanded Pin Toggle */}
              <button
                type="button"
                data-testid="floating-ball-pin-btn"
                onClick={handleToggleAlwaysPin}
                title={
                  displayMode === "always"
                    ? "当前：始终常显（点击切回自动收起；右键可切换全部三档）"
                    : displayMode === "active"
                    ? "当前：有事常显（点击锁定始终常显；右键可切换全部三档）"
                    : "当前：仅移入展开（点击锁定始终常显；右键可切换全部三档）"
                }
                aria-label="切换悬浮窗常显锁定"
                className={`relative flex h-7 w-7 cursor-pointer items-center justify-center rounded-full transition active:scale-95 focus:outline-none ${
                  displayMode === "always"
                    ? "bg-amber-400/20 text-amber-300 hover:bg-amber-400/30"
                    : "text-slate-300 hover:bg-white/10 hover:text-white"
                }`}
              >
                <Pin
                  className={`h-3.5 w-3.5 transition-transform ${
                    displayMode === "always" ? "rotate-0" : "-rotate-45"
                  }`}
                />
                {displayMode === "active" && (
                  <span className="absolute right-1 bottom-1 h-1.5 w-1.5 rounded-full bg-sky-400" />
                )}
              </button>
            </div>

            {visibleSessions.length > 0 && (
              <span className="inline-flex items-center gap-1 rounded-full bg-white/[0.07] px-2 py-0.5 font-mono text-[10px] text-slate-300">
                {blockedCount > 0 ? (
                  <>
                    <Bell className="h-2.5 w-2.5 text-amber-400" />
                    <span className="text-amber-300">{blockedCount} 待确认</span>
                  </>
                ) : rateLimitReadyCount > 0 ? (
                  <>
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
                    <span className="text-emerald-300">{rateLimitReadyCount} 可重试</span>
                  </>
                ) : errorCount > 0 ? (
                  <>
                    <span className="h-1.5 w-1.5 rounded-full bg-red-500" />
                    <span className="text-red-300">{errorCount} 异常</span>
                  </>
                ) : rateLimitedCount > 0 ? (
                  <>
                    <span className="h-1.5 w-1.5 rounded-full bg-fuchsia-400" />
                    <span className="text-fuchsia-300">{rateLimitedCount} 受限</span>
                  </>
                ) : needsReplyCount > 0 ? (
                  <>
                    <span className="h-1.5 w-1.5 rounded-full bg-orange-400" />
                    <span className="text-orange-300">{needsReplyCount} 待回复</span>
                  </>
                ) : unreadDoneCount > 0 ? (
                  <>
                    <span className="h-1.5 w-1.5 rounded-full bg-rose-400" />
                    <span className="text-rose-300">{unreadDoneCount} 刚完成</span>
                  </>
                ) : workingCount > 0 ? (
                  <span>{workingCount} 运行中</span>
                ) : pendingDecisionCount > 0 ? (
                  <>
                    <span className="h-1.5 w-1.5 rounded-full bg-amber-300/75" />
                    <span className="text-amber-200/85">
                      {pendingDecisionCount} 待拍板
                    </span>
                  </>
                ) : (
                  <span>{workingCount} 运行中</span>
                )}
              </span>
            )}
          </div>

          {visibleSessions.length > 0 && (
            <div className="mt-1.5 flex min-h-0 flex-1 flex-col border-t border-white/10 pt-1.5">
              <div className="min-h-0 flex-1 space-y-1 overflow-y-auto pr-0.5 [scrollbar-width:thin]">
                {visibleSessions.map((s) => {
                  const isUnread = Boolean(s.isUnread);
                  const isSticky = Boolean(s.isStickyIssue);
                  const rowUi = floatingBallRowPresentation(s, clockNowMs);
                  const elapsed =
                    s.isLive && s.state === "working"
                      ? formatElapsedCompact(s.startedAt, clockNowMs)
                      : null;
                  const resetInfo =
                    s.state === "rate_limited"
                      ? formatResetClock(s.resetAt, clockNowMs)
                      : null;
                  const rowTooltip =
                    s.engine === "t3"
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
                        ? "你已查看过此提问，暂未回复 · 发出新消息 / Settle 或点右侧 ✓ 即可清除"
                        : elapsed
                        ? `运行中（已耗时 ${elapsed}）· 点击直达 T3 Code 该具体会话`
                        : "点击直达 T3 Code 该具体会话（自动消红点）"
                      : s.engine === "agy"
                      ? `点击执行 agy -r ${s.id} 接管反重力会话`
                      : isUnread
                      ? `点击切回原终端或接管刚完成的会话（自动消红点）`
                      : `点击优先切回原终端，无原窗口时执行 claude attach ${s.id}`;
                  return (
                    <div
                      key={`${s.engine}:${s.id}`}
                      className="group flex w-full items-center gap-1 rounded-lg bg-white/[0.05] pr-1 transition hover:bg-white/[0.12]"
                    >
                      <button
                        type="button"
                        onClick={() => {
                          if (s.engine === "t3") {
                            api.focusT3AppWindow(null, s.cwd, s.id).catch(() => {});
                            if (isUnread) {
                              markSessionsReadOptimistic([s.markReadId]);
                            }
                          } else if (s.engine === "agy") {
                            if (isUnread) {
                              markSessionsReadOptimistic([s.markReadId]);
                            }
                            api
                              .openAgyResumeTerminal(s.cwd ?? "", s.id)
                              .catch(() => {});
                          } else {
                            if (isUnread) {
                              markSessionsReadOptimistic([s.markReadId]);
                            }
                            api
                              .openClaudeAttachTerminal(s.cwd ?? "", s.id, s.sessionId)
                              .catch(() => {});
                          }
                        }}
                        title={rowTooltip}
                        className="flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-2 px-2 py-1 text-left text-[11px] text-slate-200 focus:outline-none"
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span
                            className={`h-1.5 w-1.5 shrink-0 rounded-full ${rowUi.dotClass}`}
                          />
                          {s.engine === "t3" && (
                            <span className="shrink-0 rounded bg-emerald-500/25 px-1 font-mono text-[9px] font-semibold text-emerald-200">
                              {t3ShortBadge(s.t3Provider)}
                            </span>
                          )}
                          {s.engine === "agy" && (
                            <span className="shrink-0 rounded bg-indigo-500/25 px-1 font-mono text-[9px] font-semibold text-indigo-200">
                              AGY
                            </span>
                          )}
                          <span className="truncate font-medium">
                            {s.name || s.id}
                          </span>
                        </span>
                        <span className="inline-flex shrink-0 items-center gap-1 text-[10px]">
                          {elapsed && (
                            <span className="font-mono text-[9px] text-slate-400">
                              {elapsed}
                            </span>
                          )}
                          <span
                            className={`inline-flex items-center gap-0.5 ${rowUi.actionClass}`}
                          >
                            <Terminal className="h-2.5 w-2.5" />
                            {rowUi.actionLabel}
                          </span>
                        </span>
                      </button>
                      {s.engine === "t3" &&
                        s.contextUsedTokens != null &&
                        s.contextUsedTokens > 0 &&
                        (() => {
                          const ctxStatus = classifyT3ContextStatus(
                            {
                              provider: s.t3Provider || "",
                              contextUsedTokens: s.contextUsedTokens,
                              idleDays: 0,
                            },
                            contextConfig
                          );
                          const sz = formatContextTokensCompact(s.contextUsedTokens);
                          const cap = formatContextTokensCompact(s.contextMaxTokens);
                          if (ctxStatus === "active_critical" || ctxStatus === "active_warn") {
                            const isCrit = ctxStatus === "active_critical";
                            return (
                              <button
                                type="button"
                                data-testid={`floating-ball-ctx-${s.id}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  api.focusT3AppWindow(null, s.cwd, s.id).catch(() => {});
                                }}
                                title={`当前上下文 ${sz}${cap !== "—" ? ` / ${cap}` : ""} · ${
                                  isCrit
                                    ? "已超红线，点击直跳 T3 执行 /compact 或 handoff"
                                    : "已达预警线，点击直跳 T3 查看"
                                }`}
                                className={`shrink-0 cursor-pointer rounded px-1 py-0.5 font-mono text-[9px] font-semibold transition focus:outline-none ${
                                  isCrit
                                    ? "bg-rose-500/25 text-rose-300 ring-1 ring-rose-400/45 hover:bg-rose-500/40"
                                    : "bg-amber-500/20 text-amber-300 ring-1 ring-amber-400/35 hover:bg-amber-500/35"
                                }`}
                              >
                                {sz}
                              </button>
                            );
                          }
                          return (
                            <span
                              title={`当前上下文 ${sz}${cap !== "—" ? ` / ${cap}` : ""}`}
                              className="shrink-0 px-0.5 font-mono text-[9px] text-slate-500"
                            >
                              {sz}
                            </span>
                          );
                        })()}
                      {s.engine === "t3" && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            api.floatingBallOpenT3ThreadPreview(s.id).catch(() => {});
                            if (isUnread) {
                              markSessionsReadOptimistic([s.markReadId]);
                            }
                          }}
                          title="在 AI 项目管理器中快速预览最近对话"
                          aria-label="预览对话"
                          className="flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-slate-400 opacity-75 transition hover:bg-sky-500/20 hover:text-sky-300 hover:opacity-100 focus:outline-none"
                        >
                          <Eye className="h-3 w-3" />
                        </button>
                      )}
                      {!(s.isLive && (s.state === "working" || s.state === "blocked")) && (
                        <button
                          type="button"
                          data-testid={`floating-ball-closeout-${s.id}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (isUnread) {
                              markSessionsReadOptimistic([s.markReadId]);
                            }
                            const payload =
                              s.engine === "t3"
                                ? {
                                    t3ThreadId: s.id,
                                    sessionName: s.name,
                                    projectPath: s.cwd,
                                    engine: "t3",
                                    isRunning: false,
                                  }
                                : s.engine === "agy"
                                ? {
                                    sessionId: s.id,
                                    sessionName: s.name,
                                    projectPath: s.cwd,
                                    engine: "agy",
                                    isRunning: false,
                                  }
                                : {
                                    sessionId: s.sessionId ?? null,
                                    jobId: s.id,
                                    sessionName: s.name,
                                    projectPath: s.cwd,
                                    engine: "claude",
                                    isRunning: false,
                                  };
                            api
                              .floatingBallOpenSessionProgress(payload)
                              .catch(() => {});
                          }}
                          title="一键收尾：唤起主窗口记进展、勾待改并收口该会话（自动消红点）"
                          aria-label="一键收尾"
                          className="flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-slate-400 opacity-80 transition hover:bg-emerald-500/25 hover:text-emerald-300 hover:opacity-100 focus:outline-none"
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
                          className="flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-slate-400 opacity-75 transition hover:bg-emerald-500/20 hover:text-emerald-300 hover:opacity-100 focus:outline-none"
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
                          title="忽略此受限/出错常驻提醒（本次不再显示，下次新跑异常仍会提醒）"
                          aria-label="忽略异常提醒"
                          className="flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-slate-400 opacity-75 transition hover:bg-rose-500/25 hover:text-rose-300 hover:opacity-100 focus:outline-none"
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
                              ? "标记已处理（移出待回复，不再保留）"
                              : "标记已读（清除红点，不打开终端）"
                          }
                          aria-label="标记已读"
                          className="flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-slate-400 opacity-70 transition hover:bg-emerald-500/20 hover:text-emerald-300 hover:opacity-100 focus:outline-none"
                        >
                          <Check className="h-3 w-3" />
                        </button>
                      ) : null}
                    </div>
                  );
                })}
              </div>

              {hasFooterBar && (
                <div className="mt-1 flex items-center gap-1">
                  {canToggleExpand && (
                    <button
                      type="button"
                      data-testid="floating-ball-expand-toggle"
                      onClick={() => setListExpanded((v) => !v)}
                      className="flex min-w-0 flex-1 cursor-pointer items-center justify-center gap-1 rounded-lg bg-white/[0.05] px-2 py-1 text-[10px] text-slate-300 transition hover:bg-white/[0.12] hover:text-white focus:outline-none"
                    >
                      {overflowCount > 0 ? (
                        <>
                          <ChevronDown className="h-3 w-3 shrink-0 text-sky-400" />
                          <span className="truncate">
                            还有 {overflowCount} 条 · 点击展开
                          </span>
                        </>
                      ) : (
                        <>
                          <ChevronUp className="h-3 w-3 shrink-0 text-slate-400" />
                          <span className="truncate">
                            收起（保留前 {maxItems} 条）
                          </span>
                        </>
                      )}
                    </button>
                  )}
                  {unreadDoneCount >= 2 && (
                    <button
                      type="button"
                      data-testid="floating-ball-mark-all-read"
                      onClick={() => {
                        markAllSessionsReadOptimistic();
                      }}
                      title="清除全部未读红点"
                      className={`inline-flex shrink-0 cursor-pointer items-center justify-center gap-1 rounded-lg bg-rose-500/15 px-2 py-1 text-[10px] font-medium text-rose-300 transition hover:bg-rose-500/25 focus:outline-none ${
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
