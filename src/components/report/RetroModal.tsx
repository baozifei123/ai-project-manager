import {
  Archive,
  Check,
  Copy,
  Download,
  Eye,
  History,
  ListChecks,
  Pencil,
  Plus,
  RotateCcw,
  Sparkles,
  Trash2,
  Trophy,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, copyTextToClipboard } from "../../api";
import { formatRankingsDigestMarkdown } from "../../lib/rankingMarkdown";
import {
  buildAntiAmnesiaBuckets,
  formatAntiAmnesiaMarkdown,
} from "../../lib/reportInsights";
import {
  formatRetroMarkdown,
  RETRO_MODES,
  type RetroMode,
} from "../../lib/retroMarkdown";
import { formatShowcaseBriefingSection } from "../../lib/showcaseUtils";
import {
  buildCrossEngineTopSessions,
  buildProjectRoiRows,
  formatDiagnosticsMarkdown,
  generateTokenDiagnostics,
  type InsightsDateRange,
} from "../../lib/tokenDiagnostics";
import type {
  AiEngine,
  AppSettings,
  CodexSessionEntry,
  PeriodReport,
  ProjectView,
  RankingsSnapshot,
  RetroArchiveRecord,
  RetroFlagItem,
  ShowcaseSnapshot,
} from "../../types";
import { MarkdownPreview } from "../MarkdownPreview";

interface RetroModalProps {
  open: boolean;
  onClose: () => void;
  report: PeriodReport | null;
  rankings: RankingsSnapshot | null;
  showcase?: ShowcaseSnapshot | null;
  excludeNonWork?: boolean;
  onChangeExcludeNonWork?: (next: boolean) => void;
  retroArchives: RetroArchiveRecord[];
  initialFlags?: RetroFlagItem[];
  sharedRange: InsightsDateRange;
  projects: ProjectView[];
  settings: AppSettings | null;
  enabledAiEngines: AiEngine[];
  onArchivesChanged: (next: RetroArchiveRecord[]) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}

interface SuggestedFlag {
  key: string;
  projectId: string;
  projectName: string;
  tag: string;
  text: string;
}

const EMPTY_RETRO_FLAGS: RetroFlagItem[] = [];

export function RetroModal({
  open,
  onClose,
  report,
  rankings,
  showcase = null,
  excludeNonWork: controlledExcludeNonWork,
  onChangeExcludeNonWork,
  retroArchives,
  initialFlags = EMPTY_RETRO_FLAGS,
  sharedRange,
  projects,
  settings,
  enabledAiEngines,
  onArchivesChanged,
  onToast,
}: RetroModalProps) {
  const [retroMode, setRetroMode] = useState<RetroMode>(() => {
    try {
      const v = window.localStorage.getItem("ai-pm-retro-mode-v1");
      if (v === "workload" || v === "briefing" || v === "audit") return v;
    } catch {}
    return "workload";
  });
  const [localExcludeNonWork, setLocalExcludeNonWork] = useState<boolean>(false);
  const excludeNonWork = controlledExcludeNonWork ?? localExcludeNonWork;
  const setExcludeNonWork = (next: boolean) => {
    if (onChangeExcludeNonWork) onChangeExcludeNonWork(next);
    else setLocalExcludeNonWork(next);
  };
  const [viewMode, setViewMode] = useState<"preview" | "edit">("preview");
  const [draft, setDraft] = useState<string>("");
  const [isDirty, setIsDirty] = useState<boolean>(false);
  const [appendingDiag, setAppendingDiag] = useState<boolean>(false);
  const [diagIncluded, setDiagIncluded] = useState<boolean>(false);
  const [antiAmnesiaIncluded, setAntiAmnesiaIncluded] = useState<boolean>(false);
  const [showcaseIncluded, setShowcaseIncluded] = useState<boolean>(false);

  // Archive & Next-period Flags state
  const [historyOpen, setHistoryOpen] = useState<boolean>(false);
  const [selectedArchiveId, setSelectedArchiveId] = useState<string | null>(null);
  const [selectedFlags, setSelectedFlags] = useState<RetroFlagItem[]>([]);
  const [customFlagText, setCustomFlagText] = useState<string>("");
  const [savingArchive, setSavingArchive] = useState<boolean>(false);

  const diagReqRef = useRef(0);
  const t3HomeOverride = settings?.t3codeHomePath?.trim() || null;

  useEffect(() => {
    try {
      window.localStorage.setItem("ai-pm-retro-mode-v1", retroMode);
    } catch {}
  }, [retroMode]);

  // Regenerate draft whenever modal opens or inputs change
  useEffect(() => {
    if (!open || !report) return;
    setDraft(formatRetroMarkdown(report, retroMode, { excludeNonWork }));
    setIsDirty(false);
    setDiagIncluded(false);
    setAntiAmnesiaIncluded(false);
    setShowcaseIncluded(false);
    setSelectedArchiveId(null);
    setSelectedFlags(initialFlags);
    setCustomFlagText("");
  }, [open, report, retroMode, excludeNonWork, initialFlags]);

  // Esc key closes modal
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const antiAmnesia = useMemo(
    () => buildAntiAmnesiaBuckets({ report, rankings, projects }),
    [report, rankings, projects]
  );

  const suggestedFlags = useMemo<SuggestedFlag[]>(() => {
    const list: SuggestedFlag[] = [];
    const seen = new Set<string>();
    for (const item of antiAmnesia.unfinished.slice(0, 3)) {
      if (seen.has(item.projectId)) continue;
      seen.add(item.projectId);
      const reason =
        item.dirtyCount > 0
          ? `收尾 ${item.dirtyCount} 个未提交改动`
          : item.aheadCount > 0
          ? `推送 ${item.aheadCount} 个本地提交`
          : "完成代码复盘";
      list.push({
        key: `proj:${item.projectId}`,
        projectId: item.projectId,
        projectName: item.projectName,
        tag: "未收尾",
        text: `${item.projectName}：${reason}`,
      });
    }
    for (const item of antiAmnesia.stalled.slice(0, 3)) {
      if (seen.has(item.projectId)) continue;
      seen.add(item.projectId);
      list.push({
        key: `proj:${item.projectId}`,
        projectId: item.projectId,
        projectName: item.projectName,
        tag: `闲置${item.idleDays}天`,
        text: `接续 ${item.projectName}（已闲置 ${item.idleDays} 天）`,
      });
    }
    for (const item of antiAmnesia.uncommitted.slice(0, 2)) {
      if (seen.has(item.projectId)) continue;
      seen.add(item.projectId);
      list.push({
        key: `proj:${item.projectId}`,
        projectId: item.projectId,
        projectName: item.projectName,
        tag: "仅对话",
        text: `核对 ${item.projectName} 的 AI 对话结论并落盘`,
      });
    }
    return list.slice(0, 6);
  }, [antiAmnesia]);

  if (!open) return null;

  const selectedArchive = selectedArchiveId
    ? retroArchives.find((a) => a.id === selectedArchiveId) ?? null
    : null;
  const activeMarkdown = selectedArchive ? selectedArchive.markdown : draft;

  const handleSelectMode = (mode: RetroMode) => {
    setSelectedArchiveId(null);
    setRetroMode(mode);
    setExcludeNonWork(mode === "briefing");
  };

  const handleToggleDiagnostics = async () => {
    if (!report || appendingDiag || selectedArchive) return;
    const markers = ["## 多口径榜单与效能摘要", "## Token 效能诊断与省流建议"];
    if (diagIncluded) {
      setDraft((prev) => {
        let cut = -1;
        for (const m of markers) {
          const i = prev.indexOf(m);
          if (i >= 0 && (cut < 0 || i < cut)) cut = i;
        }
        return cut >= 0 ? prev.slice(0, cut).trimEnd() : prev;
      });
      setDiagIncluded(false);
      return;
    }

    const reqId = diagReqRef.current + 1;
    diagReqRef.current = reqId;
    setAppendingDiag(true);
    try {
      const diagRange = {
        startDate: report.sinceDate,
        endDate: report.untilDate,
      };
      const [board, codex, t3] = await Promise.all([
        api
          .getTokenSessionLeaderboard(report.days || 7, 20, diagRange)
          .catch(() => null),
        enabledAiEngines.includes("codex")
          ? api.listCodexSessions(false).catch(() => [] as CodexSessionEntry[])
          : Promise.resolve([] as CodexSessionEntry[]),
        enabledAiEngines.includes("t3")
          ? api.getT3Overview(t3HomeOverride).catch(() => null)
          : Promise.resolve(null),
      ]);
      if (diagReqRef.current !== reqId) return;

      const claudeSessions = board?.sessions ?? [];
      const cross = buildCrossEngineTopSessions({
        claudeSessions,
        codexSessions: codex,
        t3Overview: t3,
        projects,
        settings,
        days: report.days || 7,
        startDate: report.sinceDate,
        endDate: report.untilDate,
      });
      const roi = buildProjectRoiRows(report, claudeSessions);
      const advices = generateTokenDiagnostics({
        report,
        claudeSessions,
        crossSessions: cross,
        roiRows: roi,
        projects,
        rangeLabel: sharedRange.label,
      });
      const diagSection = formatDiagnosticsMarkdown({
        days: report.days || 7,
        rangeLabel: sharedRange.label,
        advices,
        topSessions: cross,
        roiRows: roi,
      });
      const section = rankings
        ? `${formatRankingsDigestMarkdown(rankings)}\n\n${diagSection}`
        : diagSection;

      setDraft((prev) => {
        let cut = -1;
        for (const m of markers) {
          const i = prev.indexOf(m);
          if (i >= 0 && (cut < 0 || i < cut)) cut = i;
        }
        const base = cut >= 0 ? prev.slice(0, cut).trimEnd() : prev.trimEnd();
        return `${base}\n\n${section}`;
      });
      setDiagIncluded(true);
      onToast("已附入异常诊断摘要", "success");
    } catch (err) {
      if (diagReqRef.current === reqId) {
        onToast(`附入诊断失败: ${String(err)}`, "error");
      }
    } finally {
      if (diagReqRef.current === reqId) setAppendingDiag(false);
    }
  };

  const handleToggleAntiAmnesia = () => {
    if (!report || selectedArchive) return;
    const marker = "## 待接续与防遗忘清单";
    if (antiAmnesiaIncluded) {
      setDraft((prev) => {
        const idx = prev.indexOf(marker);
        if (idx < 0) return prev;
        const after = prev.slice(idx + marker.length);
        const nextHeading = after.search(/\n## /);
        const head = prev.slice(0, idx).trimEnd();
        const tail = nextHeading >= 0 ? after.slice(nextHeading) : "";
        return `${head}${tail}`.trimEnd();
      });
      setAntiAmnesiaIncluded(false);
      return;
    }
    const section = formatAntiAmnesiaMarkdown(antiAmnesia);
    setDraft((prev) => {
      const base = prev.trimEnd();
      return `${base}\n\n${section}`;
    });
    setAntiAmnesiaIncluded(true);
    onToast("已附入待接续与防遗忘清单", "success");
  };

  const handleToggleShowcase = () => {
    if (!report || !showcase || selectedArchive) return;
    const markers = ["## 本期交付成果清单", "## 核心交付成果概览"];
    if (showcaseIncluded) {
      setDraft((prev) => {
        for (const marker of markers) {
          const idx = prev.indexOf(marker);
          if (idx >= 0) {
            const after = prev.slice(idx + marker.length);
            const nextHeading = after.search(/\n## /);
            const head = prev.slice(0, idx).trimEnd();
            const tail = nextHeading >= 0 ? after.slice(nextHeading) : "";
            return `${head}${tail}`.trimEnd();
          }
        }
        return prev;
      });
      setShowcaseIncluded(false);
      return;
    }
    const section = formatShowcaseBriefingSection(showcase, excludeNonWork);
    setDraft((prev) => `${prev.trimEnd()}\n\n${section}`);
    setShowcaseIncluded(true);
    onToast("已附入交付成果清单", "success");
  };

  const handleToggleSuggestedFlag = (sug: SuggestedFlag) => {
    setSelectedFlags((prev) => {
      const exists = prev.some((f) => f.id === sug.key);
      if (exists) return prev.filter((f) => f.id !== sug.key);
      return [
        ...prev,
        {
          id: sug.key,
          projectId: sug.projectId,
          projectName: sug.projectName,
          text: sug.text,
          done: false,
          doneAt: null,
        },
      ];
    });
  };

  const handleAddCustomFlag = () => {
    const txt = customFlagText.trim();
    if (!txt) return;
    setSelectedFlags((prev) => [
      ...prev,
      {
        id: `custom:${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        projectId: null,
        projectName: null,
        text: txt,
        done: false,
        doneAt: null,
      },
    ]);
    setCustomFlagText("");
  };

  const handleSaveArchive = async () => {
    if (!report || savingArchive) return;
    setSavingArchive(true);
    try {
      const modeLabel =
        RETRO_MODES.find((m) => m.id === retroMode)?.label ?? "复盘";
      const rangeTitle =
        report.sinceDate === report.untilDate
          ? report.sinceDate
          : `${report.sinceDate} ~ ${report.untilDate}`;
      const saved = await api.saveRetroArchive({
        title: `${rangeTitle} · ${modeLabel}`,
        startDate: report.sinceDate,
        endDate: report.untilDate,
        mode: retroMode,
        markdown: draft,
        flags: selectedFlags,
      });
      const nextList = [
        saved,
        ...retroArchives.filter((a) => a.id !== saved.id),
      ];
      onArchivesChanged(nextList);
      setHistoryOpen(true);
      onToast(
        selectedFlags.length > 0
          ? `已保存复盘归档，并记录 ${selectedFlags.length} 条下期待办`
          : "已保存本期复盘归档",
        "success"
      );
    } catch (err) {
      onToast(`保存归档失败: ${String(err)}`, "error");
    } finally {
      setSavingArchive(false);
    }
  };

  const handleDeleteArchive = async (id: string) => {
    try {
      await api.deleteRetroArchive(id);
      const nextList = retroArchives.filter((a) => a.id !== id);
      onArchivesChanged(nextList);
      if (selectedArchiveId === id) setSelectedArchiveId(null);
      onToast("已删除该复盘归档", "info");
    } catch (err) {
      onToast(`删除归档失败: ${String(err)}`, "error");
    }
  };

  const handleToggleArchiveFlag = async (
    archiveId: string,
    flagId: string,
    done: boolean
  ) => {
    try {
      const updated = await api.toggleRetroFlag(archiveId, flagId, done);
      onArchivesChanged(
        retroArchives.map((a) => (a.id === updated.id ? updated : a))
      );
    } catch (err) {
      onToast(`更新待办状态失败: ${String(err)}`, "error");
    }
  };

  const handleCopy = async () => {
    try {
      await copyTextToClipboard(activeMarkdown);
      onToast("已复制 Markdown 到剪贴板", "success");
    } catch (err) {
      onToast(`复制失败: ${String(err)}`, "error");
    }
  };

  const handleExport = async () => {
    const defaultName = selectedArchive
      ? `AI项目复盘-${selectedArchive.startDate}-至-${selectedArchive.endDate}.md`
      : report
      ? `AI项目复盘-${report.sinceDate}-至-${report.untilDate}.md`
      : "AI项目复盘.md";
    const filePath = await api.pickSaveMarkdownFile(defaultName);
    if (!filePath) return;
    try {
      await api.writeTextFile(filePath, activeMarkdown);
      onToast(`已导出至 ${filePath}`, "success");
    } catch (err) {
      onToast(`导出失败: ${String(err)}`, "error");
    }
  };

  const handleReset = () => {
    if (!report) return;
    setDraft(formatRetroMarkdown(report, retroMode, { excludeNonWork }));
    setIsDirty(false);
    setDiagIncluded(false);
    setAntiAmnesiaIncluded(false);
    setShowcaseIncluded(false);
  };

  return (
    <div
      data-testid="retro-focus-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex h-[min(88vh,880px)] w-[min(1160px,94vw)] flex-col overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--surface-panel)] shadow-2xl">
        {/* Clean Header */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-hairline)] px-6 py-4">
          <div className="flex flex-wrap items-center gap-3">
            <h2 className="text-[15px] font-semibold tracking-tight text-[var(--text-primary)]">
              生成复盘
            </h2>
            {selectedArchive ? (
              <span className="inline-flex items-center gap-2 text-xs text-[var(--accent)]">
                正在查阅归档：{selectedArchive.title}
                <button
                  type="button"
                  onClick={() => setSelectedArchiveId(null)}
                  className="rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-medium hover:brightness-95"
                >
                  返回本期草稿
                </button>
              </span>
            ) : (
              <>
                {report && (
                  <span className="font-mono text-xs text-[var(--text-muted)]">
                    {report.sinceDate} ~ {report.untilDate}
                  </span>
                )}
                <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-xs">
                  {RETRO_MODES.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      data-testid={`retro-mode-${m.id}`}
                      onClick={() => handleSelectMode(m.id)}
                      className={`rounded-md px-2.5 py-1 font-medium transition ${
                        retroMode === m.id
                          ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                          : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="retro-toggle-history"
              onClick={() => setHistoryOpen((v) => !v)}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                historyOpen
                  ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                  : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              <History className="h-3.5 w-3.5" />
              历史归档
              {retroArchives.length > 0 && (
                <span className="font-mono text-[10.5px]">
                  {retroArchives.length}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭复盘窗口"
              className="rounded-lg p-1.5 text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Action Sub-Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-hairline)] bg-[var(--surface-base)]/50 px-6 py-2.5 text-xs">
          {selectedArchive ? (
            <div className="flex items-center gap-3 text-[var(--text-muted)]">
              <span className="font-mono text-[11px]">
                归档时间：{selectedArchive.createdAt.slice(0, 16).replace("T", " ")}
              </span>
              {selectedArchive.flags.length > 0 && (
                <span>
                  Flag 完成{" "}
                  {selectedArchive.flags.filter((f) => f.done).length}/
                  {selectedArchive.flags.length}
                </span>
              )}
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-3">
              <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-0.5">
                <button
                  type="button"
                  onClick={() => setViewMode("preview")}
                  className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition ${
                    viewMode === "preview"
                      ? "bg-[var(--surface-subtle)] text-[var(--text-primary)]"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <Eye className="h-3 w-3" />
                  预览
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode("edit")}
                  className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition ${
                    viewMode === "edit"
                      ? "bg-[var(--surface-subtle)] text-[var(--text-primary)]"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <Pencil className="h-3 w-3" />
                  编辑
                </button>
              </div>

              <label className="inline-flex cursor-pointer items-center gap-1.5 text-[var(--text-secondary)]">
                <input
                  type="checkbox"
                  checked={excludeNonWork}
                  onChange={(e) => setExcludeNonWork(e.target.checked)}
                  className="accent-[var(--accent)]"
                />
                仅工作项目
              </label>

              <button
                type="button"
                disabled={!report || appendingDiag}
                onClick={() => void handleToggleDiagnostics()}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 font-medium transition disabled:opacity-50 ${
                  diagIncluded
                    ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                    : "border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Sparkles className="h-3 w-3" />
                {appendingDiag
                  ? "生成诊断中..."
                  : diagIncluded
                  ? "已附入榜单与诊断"
                  : "附入榜单与诊断"}
              </button>

              <button
                type="button"
                disabled={!report}
                onClick={handleToggleAntiAmnesia}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 font-medium transition disabled:opacity-50 ${
                  antiAmnesiaIncluded
                    ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                    : "border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                <ListChecks className="h-3 w-3" />
                {antiAmnesiaIncluded ? "已附入防遗忘清单" : "附入防遗忘清单"}
              </button>

              <button
                type="button"
                disabled={!report || !showcase}
                onClick={handleToggleShowcase}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 font-medium transition disabled:opacity-50 ${
                  showcaseIncluded
                    ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                    : "border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Trophy className="h-3 w-3" />
                {showcaseIncluded ? "已附入交付成果" : "附入交付成果"}
              </button>

              {isDirty && (
                <button
                  type="button"
                  onClick={handleReset}
                  className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <RotateCcw className="h-3 w-3" />
                  重置初稿
                </button>
              )}
            </div>
          )}

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleExport()}
              disabled={!activeMarkdown}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-3 py-1.5 font-medium text-[var(--text-primary)] transition hover:bg-[var(--surface-subtle)] disabled:opacity-50"
            >
              <Download className="h-3.5 w-3.5" />
              导出 .md
            </button>
            <button
              type="button"
              onClick={() => void handleCopy()}
              disabled={!activeMarkdown}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-solid)] px-3.5 py-1.5 font-medium text-white transition hover:bg-[var(--accent-solid-hover)] disabled:opacity-50"
            >
              <Copy className="h-3.5 w-3.5" />
              复制 Markdown
            </button>
          </div>
        </div>

        {/* Main Body: Optional History Sidebar + Document Canvas */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {historyOpen && (
            <aside
              data-testid="retro-history-sidebar"
              className="flex w-64 shrink-0 flex-col border-r border-[var(--border-hairline)] bg-[var(--surface-base)]/40 text-xs"
            >
              <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-4 py-2.5">
                <span className="font-medium text-[var(--text-primary)]">
                  本地复盘归档
                </span>
                {selectedArchive && (
                  <button
                    type="button"
                    onClick={() => setSelectedArchiveId(null)}
                    className="text-[11px] text-[var(--accent)] hover:underline"
                  >
                    新草稿
                  </button>
                )}
              </div>
              <div className="flex-1 divide-y divide-[var(--border-hairline)] overflow-y-auto">
                {retroArchives.length === 0 ? (
                  <div className="px-4 py-8 text-center text-[11px] text-[var(--text-muted)]">
                    暂无归档记录。在底部勾选下期 Flag 并点击「保存归档」即可留存。
                  </div>
                ) : (
                  retroArchives.map((arch) => {
                    const active = selectedArchiveId === arch.id;
                    const openCount = arch.flags.filter((f) => !f.done).length;
                    return (
                      <div
                        key={arch.id}
                        onClick={() => setSelectedArchiveId(arch.id)}
                        className={`group flex cursor-pointer items-start justify-between gap-2 px-4 py-3 transition ${
                          active
                            ? "bg-[var(--accent-soft)]/70"
                            : "hover:bg-[var(--surface-subtle)]/70"
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="truncate font-medium text-[var(--text-primary)]">
                            {arch.title}
                          </div>
                          <div className="mt-0.5 flex items-center gap-2 font-mono text-[10.5px] text-[var(--text-muted)]">
                            <span>{arch.createdAt.slice(0, 10)}</span>
                            {arch.flags.length > 0 && (
                              <span
                                className={
                                  openCount > 0
                                    ? "text-amber-600 dark:text-amber-400"
                                    : "text-emerald-600 dark:text-emerald-400"
                                }
                              >
                                {openCount > 0
                                  ? `${openCount} 待办`
                                  : "Flag 已清"}
                              </span>
                            )}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleDeleteArchive(arch.id);
                          }}
                          title="删除归档"
                          className="rounded p-1 text-[var(--text-muted)] opacity-0 transition hover:bg-rose-500/10 hover:text-rose-500 group-hover:opacity-100"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    );
                  })
                )}
              </div>
            </aside>
          )}

          {/* Document Preview / Edit */}
          <div className="min-w-0 flex-1 overflow-y-auto">
            {selectedArchive ? (
              <div className="mx-auto max-w-[780px] space-y-6 px-8 py-7">
                {selectedArchive.flags.length > 0 && (
                  <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)]/60 p-4 text-xs">
                    <div className="mb-2 font-medium text-[var(--text-primary)]">
                      该期立下的下期 Flag
                    </div>
                    <div className="space-y-1.5">
                      {selectedArchive.flags.map((f) => (
                        <label
                          key={f.id}
                          className={`flex cursor-pointer items-center gap-2 ${
                            f.done
                              ? "text-[var(--text-muted)] line-through"
                              : "text-[var(--text-primary)]"
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={f.done}
                            onChange={(e) =>
                              void handleToggleArchiveFlag(
                                selectedArchive.id,
                                f.id,
                                e.target.checked
                              )
                            }
                            className="accent-[var(--accent)]"
                          />
                          <span>{f.text}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                )}
                <MarkdownPreview content={selectedArchive.markdown} />
              </div>
            ) : !report ? (
              <div className="flex h-full items-center justify-center text-xs text-[var(--text-muted)]">
                正在准备复盘数据...
              </div>
            ) : viewMode === "preview" ? (
              <div className="mx-auto max-w-[780px] px-8 py-7">
                <MarkdownPreview content={draft} />
              </div>
            ) : (
              <textarea
                value={draft}
                onChange={(e) => {
                  setDraft(e.target.value);
                  setIsDirty(true);
                }}
                spellCheck={false}
                className="h-full w-full resize-none bg-transparent px-8 py-6 font-mono text-[13px] leading-relaxed text-[var(--text-primary)] outline-none"
              />
            )}
          </div>
        </div>

        {/* Bottom Footer: Next-Period Flags + Save Archive (Current Draft only) */}
        {!selectedArchive && report && (
          <div
            data-testid="retro-archive-footer"
            className="shrink-0 space-y-2.5 border-t border-[var(--border-hairline)] bg-[var(--surface-base)]/60 px-6 py-3 text-xs"
          >
            {suggestedFlags.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="mr-1 text-[11px] font-medium text-[var(--text-muted)]">
                  顺手立下期 Flag：
                </span>
                {suggestedFlags.map((sug) => {
                  const picked = selectedFlags.some((f) => f.id === sug.key);
                  return (
                    <button
                      key={sug.key}
                      type="button"
                      onClick={() => handleToggleSuggestedFlag(sug)}
                      className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] transition ${
                        picked
                          ? "border-[var(--accent-border)] bg-[var(--accent-soft)] font-medium text-[var(--accent)]"
                          : "border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {picked && <Check className="h-2.5 w-2.5" />}
                      <span>{sug.projectName}</span>
                      <span className="text-[10px] opacity-70">{sug.tag}</span>
                    </button>
                  );
                })}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                {selectedFlags
                  .filter(
                    (f) => f.id.startsWith("custom:") || f.id.startsWith("triage:")
                  )
                  .map((f) => (
                    <span
                      key={f.id}
                      className="inline-flex items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] text-[var(--accent)]"
                    >
                      {f.text}
                      <button
                        type="button"
                        onClick={() =>
                          setSelectedFlags((prev) =>
                            prev.filter((item) => item.id !== f.id)
                          )
                        }
                        className="rounded p-0.5 hover:bg-black/10"
                      >
                        <X className="h-2.5 w-2.5" />
                      </button>
                    </span>
                  ))}
                <div className="flex min-w-[200px] max-w-xs flex-1 items-center gap-1">
                  <input
                    type="text"
                    value={customFlagText}
                    onChange={(e) => setCustomFlagText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        handleAddCustomFlag();
                      }
                    }}
                    placeholder="添加自定义下期必做项..."
                    className="min-w-0 flex-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent-border)]"
                  />
                  <button
                    type="button"
                    disabled={!customFlagText.trim()}
                    onClick={handleAddCustomFlag}
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-40"
                  >
                    <Plus className="h-3 w-3" />
                  </button>
                </div>
              </div>

              <button
                type="button"
                data-testid="retro-save-archive-btn"
                disabled={savingArchive}
                onClick={() => void handleSaveArchive()}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-1.5 font-medium text-[var(--accent)] transition hover:brightness-95 disabled:opacity-50"
              >
                <Archive className="h-3.5 w-3.5" />
                {savingArchive
                  ? "保存中..."
                  : selectedFlags.length > 0
                  ? `保存归档 (${selectedFlags.length} Flag)`
                  : "保存本期归档"}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
