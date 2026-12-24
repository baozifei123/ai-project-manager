import {
  Check,
  Copy,
  Edit3,
  Eye,
  EyeOff,
  FileText,
  FolderOpen,
  Moon,
  Pin,
  Plus,
  Shield,
  ShieldCheck,
  Terminal,
} from "lucide-react";
import { api, copyTextToClipboard } from "../../api";
import { normalizeWinPathKey } from "../../lib/stealthUtils";
import type { AgentSessionEntry, HiddenAgentEntry } from "../../types";
import type { SessionProgressTarget } from "../SessionToProgressModal";
import type { StealthProjectGroup } from "./StealthAutomationPanel";

export type StealthContextMenuState =
  | { kind: "visibleSession"; entry: AgentSessionEntry; x: number; y: number }
  | { kind: "hiddenSession"; entry: HiddenAgentEntry; x: number; y: number }
  | { kind: "projectGroup"; group: StealthProjectGroup; x: number; y: number };

export function StealthContextMenuOverlay({
  contextMenu,
  onClose,
  untrustedKeySet,
  onReloadOverview,
  onHibernateSingle,
  onHideSingle,
  onSetSessionPins,
  onToggleProtectSession,
  onStartEditNote,
  onRecordSessionProgress,
  onTrustSinglePath,
  onRestore,
  onHibernateProject,
  onHideProject,
  onRestoreProject,
  onToggleProtectProject,
  onToast,
}: {
  contextMenu: StealthContextMenuState | null;
  onClose: () => void;
  untrustedKeySet: Set<string>;
  onReloadOverview: (silent?: boolean) => Promise<void>;
  onHibernateSingle: (entry: AgentSessionEntry) => void;
  onHideSingle: (entry: AgentSessionEntry) => void;
  onSetSessionPins: (ids: string[], pinned: boolean) => void;
  onToggleProtectSession: (entry: AgentSessionEntry) => void;
  onStartEditNote: (entryId: string, note: string) => void;
  onRecordSessionProgress?: (target: SessionProgressTarget) => void;
  onTrustSinglePath: (dirPath: string) => void;
  onRestore: (ids: string[], autoAttach?: HiddenAgentEntry) => void;
  onHibernateProject: (group: StealthProjectGroup) => void;
  onHideProject: (group: StealthProjectGroup) => void;
  onRestoreProject: (group: StealthProjectGroup) => void;
  onToggleProtectProject: (path: string) => void;
  onToast: (
    msg: string,
    tone?: "info" | "success" | "error",
    action?: { label: string; onClick: () => void }
  ) => void;
}) {
  if (!contextMenu) return null;

  return (
    <div
      data-testid="stealth-context-menu"
      style={{ left: contextMenu.x, top: contextMenu.y }}
      onClick={(e) => e.stopPropagation()}
      className="fixed z-50 w-56 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-1.5 text-xs shadow-2xl"
    >
      {contextMenu.kind === "visibleSession" &&
        (() => {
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
                  onClose();
                  api
                    .openClaudeAttachTerminal(
                      entry.cwd ?? "",
                      entry.id,
                      entry.sessionId
                    )
                    .then(() =>
                      onToast(
                        `已接入会话：${entry.name || entry.id}`,
                        "success"
                      )
                    )
                    .catch((e) =>
                      onToast(`接入会话失败: ${String(e)}`, "error")
                    );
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
                    onClose();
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
                    onClose();
                    onHibernateSingle(entry);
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
                  onClose();
                  onHideSingle(entry);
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
                  onClose();
                  onSetSessionPins([entry.id], !entry.isPinned);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
              >
                <Pin className="h-3.5 w-3.5 text-amber-500" />
                {entry.isPinned ? "取消置顶" : "置顶会话"}
              </button>
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onToggleProtectSession(entry);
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
                  onClose();
                  onStartEditNote(entry.id, entry.note ?? "");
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
                    onClose();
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
                      onClose();
                      onTrustSinglePath(cwd);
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
                    onClose();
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
                  onClose();
                  copyTextToClipboard(id)
                    .then(() =>
                      onToast(`已复制 ID：${id.slice(0, 12)}…`, "success")
                    )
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

      {contextMenu.kind === "hiddenSession" &&
        (() => {
          const h = contextMenu.entry;
          return (
            <>
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onRestore([h.id]);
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
                    onClose();
                    onRestore([h.id], h);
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
                    onClose();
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
                    onClose();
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
                  onClose();
                  copyTextToClipboard(id)
                    .then(() =>
                      onToast(`已复制 ID：${id.slice(0, 12)}…`, "success")
                    )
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

      {contextMenu.kind === "projectGroup" &&
        (() => {
          const g = contextMenu.group;
          const projIdleLive = g.visible.filter(
            (a) =>
              a.isLive &&
              (a.state === "done" ||
                a.state === "stopped" ||
                a.state === "failed")
          ).length;
          return (
            <>
              {g.path && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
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
                    onClose();
                    onHibernateProject(g);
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
                    onClose();
                    onHideProject(g);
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
                    onClose();
                    onRestoreProject(g);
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
                      onClose();
                      onToggleProtectProject(g.path);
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
                        onClose();
                        onTrustSinglePath(g.path);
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
                      onClose();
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
  );
}
