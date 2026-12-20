import { FolderOpen, GitBranch, RefreshCw, Trash2 } from "lucide-react";
import { useState } from "react";
import { api } from "../api";
import type { DirectoryReport, ProjectResidue } from "../types";
import type { ConfirmState } from "./ConfirmModal";

export function ProjectResidues({ onConfirm, onToast, onChanged }: {
  onConfirm: (config: ConfirmState) => void;
  onToast: (message: string, tone: "success" | "error") => void;
  onChanged: () => Promise<void>;
}) {
  const [report, setReport] = useState<DirectoryReport>();
  const [busy, setBusy] = useState(false);

  async function inspect() {
    setBusy(true);
    try {
      setReport(await api.inspectProjectDirs());
    } catch (err) {
      setReport(undefined);
      onToast(`目录检测失败，${String(err)}`, "error");
    } finally {
      setBusy(false);
    }
  }

  function confirm(row: ProjectResidue, recycle: boolean) {
    const label = !recycle ? "仅移出管理器" : row.projectId ? "移入回收站并移出管理器" : "移入回收站";
    const impact = recycle
      ? `将整个目录连同其中的所有内容移入 Windows 回收站。检测到的一级目录为 ${row.entries.join("、")}。请先确认里面没有要保留的文件。`
      : "磁盘文件和 Git 工作树均保留。";
    onConfirm({
      title: label,
      description: [row.path, impact, row.projectId ? "管理器将移除该项目记录并忽略此路径，可在忽略名单中解除。" : ""].filter(Boolean).join("\n\n"),
      confirmLabel: label,
      danger: recycle,
      onConfirm: async () => {
        setBusy(true);
        try {
          await api.cleanProjectResidue(row, recycle);
          onToast(recycle ? "目录已移入回收站" : "已移出管理器，磁盘文件保留", "success");
        } catch (err) {
          onToast(String(err), "error");
        } finally {
          await onChanged();
          await inspect();
        }
      },
    });
  }

  function open(path: string) {
    void api.openInExplorer(path).catch((err) => onToast(String(err), "error"));
  }

  return (
    <section className="max-w-3xl space-y-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5 text-xs text-[var(--text-secondary)]">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-[var(--text-primary)]">历史残留与 Git 工作树</h2>
          <p className="mt-1 text-[var(--text-muted)]">检查已纳管项目和启用的扫描目录。检测不会改动文件或项目记录。</p>
        </div>
        <button disabled={busy} onClick={inspect}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-[var(--accent-solid)] px-3 py-1.5 font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-60">
          <RefreshCw className={busy ? "h-3.5 w-3.5 animate-spin" : "h-3.5 w-3.5"} />
          {busy ? "处理中…" : report ? "重新检测" : "检测残留"}
        </button>
      </div>
      {report && <>
        {report.unavailableRoots.map((root) => (
          <p key={root} className="break-all text-amber-600">未能完整读取 {root}</p>
        ))}
        <p>{report.residues.length ? `发现 ${report.residues.length} 个候选条目，请逐项核对。` : "在可读取范围内没有发现残留项目。"}</p>
        {report.residues.length > 0 && (
          <div className="max-h-96 divide-y divide-[var(--border-hairline)] overflow-y-auto rounded-lg border border-[var(--border-hairline)]">
            {report.residues.map((row) => (
              <div key={row.path} className="space-y-1.5 p-3">
                <button onClick={() => open(row.path)} title="在文件资源管理器中打开"
                  className="flex items-center gap-2 break-all text-left font-mono text-[var(--text-primary)] hover:text-[var(--accent)]">
                  <FolderOpen className="h-3.5 w-3.5 shrink-0" />{row.path}
                </button>
                <p className="break-all text-[var(--text-muted)]">
                  {row.projectId ? "已纳管" : "未纳管"} · {row.mainPath ? `工作树归属 ${row.mainPath}` : `仅含 ${row.entries.join("、")}`}
                </p>
                {row.protectedReason ? <p className="text-amber-600">已保护 · {row.protectedReason}</p> : (
                  <div className="flex flex-wrap items-center gap-2">
                    {row.projectId && <button disabled={busy} onClick={() => confirm(row, false)}
                      className="rounded-md border border-[var(--border-hairline)] px-2 py-1 hover:bg-[var(--surface-base)]">仅移出管理器</button>}
                    {row.recycleBlocked ? <span className="text-[var(--text-muted)]">{row.recycleBlocked}</span> : (
                      <button disabled={busy} onClick={() => confirm(row, true)}
                        className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-rose-500 hover:bg-rose-500/10">
                        <Trash2 className="h-3 w-3" />{row.projectId ? "移入回收站并移出管理器" : "移入回收站"}
                      </button>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
        {!!report.worktrees.length && (
          <details>
            <summary className="cursor-pointer font-medium">已关联的工作树 · {report.worktrees.length}</summary>
            <div className="mt-2 max-h-64 space-y-2 overflow-auto">
              {report.worktrees.map((wt) => (
                <button key={wt.path} onClick={() => open(wt.path)}
                  className="block w-full break-all rounded-lg bg-[var(--surface-base)] p-2 text-left hover:text-[var(--accent)]">
                  <GitBranch className="mr-1 inline h-3 w-3" />{wt.branch} · {wt.path}
                  <span className="mt-1 block text-[var(--text-muted)]">主项目 {wt.mainPath}</span>
                </button>
              ))}
            </div>
          </details>
        )}
      </>}
    </section>
  );
}
