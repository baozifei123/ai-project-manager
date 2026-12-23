import { AlertTriangle, Brain, Code2, FileText, X } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../api";
import { formatRelativeTime } from "../lib/promptBundle";
import type {
  MemoryFileInfo,
  PlanningArtifactInfo,
  ProjectDocsAndMemory,
} from "../types";
import { MarkdownPreview } from "./MarkdownPreview";

export function ProjectDocsMemoryTab({
  projectId,
  planningArtifacts,
  onToast,
}: {
  projectId: string;
  planningArtifacts: PlanningArtifactInfo[];
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [data, setData] = useState<ProjectDocsAndMemory | null>(null);
  const [loading, setLoading] = useState(true);

  // Preview modal (works for both Planning Artifacts and Memory files)
  const [previewTitle, setPreviewTitle] = useState<string | null>(null);
  const [previewFullPath, setPreviewFullPath] = useState<string | null>(null);
  const [previewContent, setPreviewContent] = useState<string>("");
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewMode, setPreviewMode] = useState<"rendered" | "raw">("rendered");

  useEffect(() => {
    setLoading(true);
    api
      .getProjectDocsAndMemory(projectId)
      .then((res) => setData(res))
      .catch((e) => onToast(`读取文档与记忆失败: ${String(e)}`, "error"))
      .finally(() => setLoading(false));
  }, [projectId, onToast]);

  const openMemoryPreview = async (mem: MemoryFileInfo) => {
    setPreviewTitle(`Memory · ${mem.name}`);
    setPreviewFullPath(mem.fullPath);
    setPreviewLoading(true);
    try {
      const content = await api.readMemoryFile(mem.fullPath);
      setPreviewContent(content);
    } catch (err) {
      setPreviewContent(`读取失败: ${String(err)}`);
    } finally {
      setPreviewLoading(false);
    }
  };

  const openArtifactPreview = async (art: PlanningArtifactInfo) => {
    setPreviewTitle(art.relativePath);
    setPreviewFullPath(art.fullPath);
    setPreviewLoading(true);
    try {
      const content = await api.readPlanningArtifact(projectId, art.relativePath);
      setPreviewContent(content);
    } catch (err) {
      setPreviewContent(`读取失败: ${String(err)}`);
    } finally {
      setPreviewLoading(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* Memory + Planning Artifacts side by side */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        {/* Claude Project Memory */}
        <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
          <div className="mb-2.5 flex items-center justify-between">
            <h2 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
              <Brain className="h-4 w-4 text-violet-500" />
              Claude 项目记忆（只读）
            </h2>
            <span className="font-mono text-[11px] text-[var(--text-muted)]">
              {loading && !data ? "读取中..." : `${data?.memoryFiles.length ?? 0} 个文件`}
            </span>
          </div>

          {data?.memoryDirSharedWarning && (
            <div className="mb-2.5 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-[11px] text-amber-700 dark:text-amber-300">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                注意：Claude Code 将相同长度的中文目录映射到了同一个 memory
                目录，以下记忆可能包含同字数中文项目的共用条目。
              </span>
            </div>
          )}

          {!data || data.memoryFiles.length === 0 ? (
            <p className="py-5 text-center text-xs text-[var(--text-muted)]">
              {loading ? "正在读取项目记忆..." : "该项目尚未沉淀 Claude Memory 文件"}
            </p>
          ) : (
            <div className="space-y-1.5">
              {data.memoryFiles.map((mem) => (
                <div
                  key={mem.fullPath}
                  className="flex items-center justify-between rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2 text-xs hover:border-violet-500/40"
                >
                  <button
                    onClick={() => openMemoryPreview(mem)}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                  >
                    <Brain className="h-3.5 w-3.5 shrink-0 text-violet-500" />
                    <span className="truncate font-mono text-[var(--text-primary)]">
                      {mem.name}
                    </span>
                  </button>
                  <div className="ml-2 flex shrink-0 items-center gap-2 text-[11px] text-[var(--text-muted)]">
                    <span>{formatRelativeTime(mem.modifiedTs)}</span>
                    <button
                      onClick={() =>
                        api
                          .openInEditor(mem.fullPath)
                          .catch((e) => onToast(String(e), "error"))
                      }
                      title="在编辑器中打开"
                      className="rounded p-1 hover:bg-[var(--surface-subtle)] hover:text-[var(--accent)]"
                    >
                      <Code2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Project Planning Artifacts */}
        <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
          <div className="mb-2.5 flex items-center justify-between">
            <h2 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
              <FileText className="h-4 w-4 text-[var(--accent)]" />
              项目内规划文件（只读）
            </h2>
            <span className="font-mono text-[11px] text-[var(--text-muted)]">
              {planningArtifacts.length} 个文件
            </span>
          </div>

          {planningArtifacts.length === 0 ? (
            <p className="py-5 text-center text-xs text-[var(--text-muted)]">
              未探测到 AGENTS.md、CLAUDE.md、task_plan.md、progress.md、GLOSSARY.md 或
              openspec/ 文档
            </p>
          ) : (
            <div className="space-y-1.5">
              {planningArtifacts.map((art) => (
                <div
                  key={art.relativePath}
                  className="flex items-center justify-between rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2 text-xs hover:border-[var(--accent-border)]"
                >
                  <button
                    onClick={() => openArtifactPreview(art)}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                  >
                    <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                    <span className="truncate font-mono text-[var(--text-primary)]">
                      {art.relativePath}
                    </span>
                  </button>
                  <div className="ml-2 flex shrink-0 items-center gap-2 text-[11px] text-[var(--text-muted)]">
                    <span>{formatRelativeTime(art.modifiedTs)}</span>
                    <button
                      onClick={() =>
                        api
                          .openInEditor(art.fullPath)
                          .catch((e) => onToast(String(e), "error"))
                      }
                      title="在编辑器中打开原文件"
                      className="rounded p-1 hover:bg-[var(--surface-subtle)] hover:text-[var(--accent)]"
                    >
                      <Code2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      {/* Preview Modal */}
      {previewTitle && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-6 backdrop-blur-[2px]"
          onClick={() => setPreviewTitle(null)}
        >
          <div
            className="flex max-h-[82vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-4 py-3">
              <div className="flex min-w-0 items-center gap-2">
                <FileText className="h-4 w-4 text-[var(--accent)]" />
                <span className="truncate font-mono text-sm font-medium text-[var(--text-primary)]">
                  {previewTitle}
                </span>
                <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                  只读预览
                </span>
              </div>
              <div className="flex items-center gap-2">
                <div className="inline-flex rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px]">
                  <button
                    type="button"
                    data-testid="md-mode-rendered"
                    onClick={() => setPreviewMode("rendered")}
                    className={`rounded px-2 py-0.5 font-medium transition-colors ${
                      previewMode === "rendered"
                        ? "bg-[var(--surface-elevated)] text-[var(--text-primary)] shadow-sm"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    排版预览
                  </button>
                  <button
                    type="button"
                    data-testid="md-mode-raw"
                    onClick={() => setPreviewMode("raw")}
                    className={`rounded px-2 py-0.5 font-medium transition-colors ${
                      previewMode === "raw"
                        ? "bg-[var(--surface-elevated)] text-[var(--text-primary)] shadow-sm"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    源码
                  </button>
                </div>
                {previewFullPath && (
                  <button
                    onClick={() =>
                      api
                        .openInEditor(previewFullPath)
                        .catch((e) => onToast(String(e), "error"))
                    }
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] px-2.5 py-1 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--accent)]"
                  >
                    <Code2 className="h-3.5 w-3.5" />
                    在编辑器中打开
                  </button>
                )}
                <button
                  onClick={() => setPreviewTitle(null)}
                  className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>
            <div className="flex-1 overflow-y-auto p-5">
              {previewLoading ? (
                <div className="py-12 text-center text-xs text-[var(--text-muted)]">
                  正在读取文件...
                </div>
              ) : previewMode === "rendered" ? (
                <MarkdownPreview content={previewContent} />
              ) : (
                <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-[var(--text-primary)]">
                  {previewContent}
                </pre>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
