import { listen } from "@tauri-apps/api/event";
import { AlertTriangle, CheckCircle2, X } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../../api";
import { clearAllAiConfigCaches } from "../../lib/aiConfigCache";
import type { McpMonitorNotice } from "../../types";

export function McpMonitorBanner({ onOpen }: { onOpen: () => void }) {
  const [notice, setNotice] = useState<McpMonitorNotice | null>(null);
  const [dismissed, setDismissed] = useState<number>();
  useEffect(() => {
    let active = true;
    function receive(next: McpMonitorNotice) {
      if (!active) return;
      if (next.repaired) clearAllAiConfigCaches();
      setNotice(prev => prev && prev.checkedAt > next.checkedAt ? prev : next);
    }
    // Subscribe first so that an early startup scan cannot race the snapshot.
    const subscription = listen<McpMonitorNotice>("mcp-monitor-changed", e => receive(e.payload));
    void subscription.then(() => api.mcpMonitorStatus()).then(n => n && receive(n)).catch(() => {});
    return () => {
      active = false;
      void subscription.then(stop => stop()).catch(() => {});
    };
  }, []);
  if (!notice || dismissed === notice.checkedAt || (!notice.problems.length && !notice.repaired)) return null;
  const problem = notice.problems[0];
  const Icon = problem ? AlertTriangle : CheckCircle2;
  return (
    <div role="status" className="flex shrink-0 items-center gap-2 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-4 py-2 text-xs text-[var(--text-primary)]">
      <Icon className={`h-4 w-4 shrink-0 ${problem ? "text-amber-500" : "text-emerald-500"}`} />
      <span className="min-w-0 flex-1 truncate" title={notice.problems.join("\n")}>
        MCP 巡检 · {notice.repaired > 0 && `已备份并修复 ${notice.repaired} 处路径，请在新会话中验证。`}
        {problem}{notice.problems.length > 1 && ` 等 ${notice.problems.length} 项`}
      </span>
      <button type="button" className="shrink-0 hover:underline" onClick={onOpen}>查看体检</button>
      <button type="button" aria-label="关闭本次 MCP 提醒" onClick={() => setDismissed(notice.checkedAt)}><X className="h-4 w-4" /></button>
    </div>
  );
}
