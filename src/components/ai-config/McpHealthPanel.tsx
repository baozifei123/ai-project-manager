import { useEffect, useState } from "react";
import { ChevronDown, Loader2, ScanLine } from "lucide-react";
import { api } from "../../api";
import { clearAllAiConfigCaches } from "../../lib/aiConfigCache";
import type { McpHealthAction, McpHealthReport, McpProbeResult } from "../../types";

const labels: Record<McpProbeResult["status"], string> = {
  ready: "握手成功", missing: "程序缺失", launch: "启动失败", network: "网络异常",
  auth: "请检查授权", timeout: "连接超时", handshake: "握手失败", unsupported: "配置暂不支持", server: "服务端异常",
};

export function McpHealthPanel({ onRefresh, scanRequest }: { onRefresh: () => Promise<void>; scanRequest?: number }) {
  const [results, setResults] = useState<McpProbeResult[]>([]);
  const [probing, setProbing] = useState(false);
  const [report, setReport] = useState<McpHealthReport | null>(null);
  const [pending, setPending] = useState<McpHealthAction | null>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (scanRequest) void run();
  }, [scanRequest]);

  async function probe() {
    setBusy(true);
    setProbing(true);
    setError("");
    setMessage("");
    setResults([]);
    try {
      const tests = await api.probeCodexMcps();
      setResults(tests);
      setOpen(true);
      setMessage(tests.length ? `已测试 ${tests.length} 项，${tests.filter(t => t.status === "ready").length} 项握手成功。` : "没有可测试的启用项。");
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
      setProbing(false);
    }
  }

  async function run(action: McpHealthAction | null = null) {
    if (busy) return;
    setResults([]);
    setBusy(true);
    setPending(null);
    setMessage("");
    setError("");
    try {
      const next = await api.codexMcpHealth(action);
      setReport(next);
      setOpen(true);
      if (action) {
        clearAllAiConfigCaches();
        await onRefresh();
        setMessage(next.applied
          ? `已更新 ${next.applied} 处并重新检查。请在新会话中验证。`
          : "没有需要更新的配置。");
      }
    } catch (e) {
      setReport(null);
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  const issues = report?.rows.filter(r => r.issues.length).length ?? 0;
  const button = "inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] px-2.5 py-1.5 text-xs hover:bg-[var(--surface-panel)] disabled:opacity-50";
  return (
    <section className="mb-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3 text-xs text-[var(--text-primary)]" aria-busy={busy}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h4 className="flex items-center gap-1.5 font-semibold"><ScanLine className="h-4 w-4 text-sky-500" />Codex MCP 配置体检</h4>
          <p className="mt-1 text-[11px] text-[var(--text-muted)]">启动、配置变动及每 30 分钟自动检查。仅自动修复可确认的 Codex 失效路径，开关由 CC Switch 管理。</p>
        </div>
        <div className="flex items-center gap-2">
          {report && <button type="button" className={button} aria-expanded={open} onClick={() => setOpen(!open)}>
            {report.rows.length} 项 · {issues} 项需核对{report.warnings.length > 0 && ` · ${report.warnings.length} 条提醒`}
            <ChevronDown className={`h-3 w-3 ${open ? "rotate-180" : ""}`} />
          </button>}
          <button type="button" className={button} disabled={busy || !!pending} onClick={() => void run()}>
            {busy && !probing && <Loader2 className="h-3 w-3 animate-spin" />}{busy && !probing ? "处理中…" : report ? "重新检查" : "开始检查"}
          </button>
        </div>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-[var(--border-hairline)] pt-2">
        <button type="button" className={button} disabled={busy || !!pending} onClick={() => void probe()}>
          {probing && <Loader2 className="h-3 w-3 animate-spin" />}{probing ? "正在测试…" : "测试全部启用项"}
        </button>
        <span className="text-[11px] text-[var(--text-muted)]">仅手动测试会启动已配置的本地程序或连接远程服务。仅初始化，不调用工具。</span>
      </div>
      {error && <p role="alert" className="mt-2 text-red-500">{error}</p>}
      {message && <p role="status" className="mt-2">{message}</p>}
      {results.length > 0 && (
        <ul className="mt-2 max-h-56 divide-y divide-[var(--border-hairline)] overflow-auto">
          {results.map(t => (
            <li className="flex flex-wrap items-center gap-2 py-1.5" key={t.source + ":" + t.name}>
              <span className="font-medium">{t.name}</span>
              <span className="mr-auto text-[11px] text-[var(--text-muted)]">{t.source}</span>
              <span className={t.status === "ready" ? "text-emerald-600 dark:text-emerald-400" : "text-amber-600 dark:text-amber-400"}>{labels[t.status]}</span>
              <span className="w-16 text-right tabular-nums text-[var(--text-muted)]">{t.elapsedMs} ms</span>
            </li>
          ))}
        </ul>
      )}
      {report && open && (
        <div className="mt-3 space-y-2">
          {report.warnings.map(w => <p className="text-amber-600 dark:text-amber-400" key={w}>{w}</p>)}
          <div className="max-h-72 overflow-auto">
            <table className="w-full min-w-[480px] text-left text-[11px]">
              <thead className="sticky top-0 bg-[var(--surface-base)] text-[var(--text-muted)]">
                <tr><th>服务</th><th>来源</th><th>CC Switch</th><th>检查结果</th></tr>
              </thead>
              <tbody>{report.rows.map(r => (
                <tr key={r.source + ":" + r.name} className="border-t border-[var(--border-hairline)]">
                  <td className="py-2 pr-3 font-medium">{r.name}</td>
                  <td className="pr-3">{r.source}</td>
                  <td className="pr-3">{r.ccEnabled == null ? "—" : r.ccEnabled ? "开" : "关"}</td>
                  <td className={r.issues.length ? "text-amber-600 dark:text-amber-400" : "text-[var(--text-muted)]"}>
                    {r.enabled ? "启用" : "停用"}{r.issues.length > 0 && " · " + r.issues.join("，")}
                  </td>
                </tr>
              ))}</tbody>
            </table>
          </div>
          {!pending ? (
            <div className="flex flex-wrap gap-2">
              {report.pathChanges > 0 && <button type="button" disabled={busy} className={button} onClick={() => setPending("repairPaths")}>预览路径修复 · {report.pathChanges} 处</button>}
              {report.rows.some(r => r.action === "removeT3Legacy") && <button type="button" disabled={busy} className={button} onClick={() => setPending("removeT3Legacy")}>预览 T3 清理</button>}
            </div>
          ) : (
            <div className="space-y-2 rounded-lg bg-amber-500/10 p-3">
              <p>{pending === "repairPaths"
                ? `更新 ${report.rows.filter(r => r.action === pending).map(r => r.name).join("、")} 相关的 ${report.pathChanges} 处路径，包含匹配的启动命令、环境变量或通知程序。只替换为当前安装包内已存在的目标。`
                : "通过在线 T3 服务移除环境中的旧版 ai-project-manager 注册项。不会删除程序或会话。"} 写入前保留 .ai-pm.bak 备份。</p>
              <div className="flex gap-2">
                <button type="button" className={button} onClick={() => setPending(null)}>取消</button>
                <button type="button" className={button} onClick={() => void run(pending)}>确认执行并复查</button>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
