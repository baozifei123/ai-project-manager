import { useState, useEffect } from "react";
import type { BackupSnapshot } from "../../types";
import {
  Database,
  Download,
  FolderOpen,
  RefreshCw,
  Trash2,
  Upload,
} from "lucide-react";
import { api } from "../../api";
import { clearAllPageCaches } from "../../lib/pageCache";
import type {
  AppSettings,
  TelemetryStatus,
  TokenCacheStats,
} from "../../types";

export function DataBackupTab({
  draft,
  telemetryStatus,
  setTelemetryStatus,
  cacheStats,
  setCacheStats,
  clearingCache,
  setClearingCache,
  rebuildingTelemetry,
  setRebuildingTelemetry,
  handleExportBackup,
  handleImportBackup,
  onConfirm,
  onRestored,
  onToast,
}: {
  draft: AppSettings;
  telemetryStatus: TelemetryStatus | null;
  setTelemetryStatus: (next: TelemetryStatus | null) => void;
  cacheStats: TokenCacheStats | null;
  setCacheStats: (next: TokenCacheStats | null) => void;
  clearingCache: boolean;
  setClearingCache: (v: boolean) => void;
  rebuildingTelemetry: boolean;
  setRebuildingTelemetry: (v: boolean) => void;
  handleExportBackup: () => Promise<void>;
  handleImportBackup: () => Promise<void>;
  onConfirm: Parameters<typeof import("../SettingsPage").SettingsPage>[0]["onConfirm"];
  onRestored: () => Promise<void>;
  onToast: (
    msg: string,
    tone?: "info" | "success" | "error",
    action?: { label: string; onClick: () => void }
  ) => void;
}) {
  const [list, setList] = useState<BackupSnapshot[]>([]);
  const [busy, setBusy] = useState(false);
  const [listError, setListError] = useState("");
  useEffect(() => {
    let active = true;
    if (!busy) void api.listBackupSnapshots().then((items) => {
      if (active) { setList(items); setListError(""); }
    }).catch((err) => { if (active) setListError(String(err)); });
    return () => { active = false; };
  }, [busy]);

  const snapshot = async (filename?: string) => {
    setBusy(true);
    try {
      if (filename) {
        const safety = await api.restoreBackupSnapshot(filename);
        await onRestored();
        onToast("已还原，操作前的数据已保存为 " + safety.filename, "success");
      } else {
        const item = await api.createBackupSnapshot();
        onToast("已创建快照 " + item.filename, "success");
      }
    } catch (err) {
      onToast("快照操作失败：" + String(err), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="max-w-3xl rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5">
      <h2 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
        <Database className="h-4 w-4 text-[var(--accent)]" />
        数据存放、ULTE 本地遥测索引与 JSON 备份
      </h2>
      <p className="mt-1 mb-3 text-xs leading-relaxed text-[var(--text-muted)]">
        所有项目别名、阶段、进度日志、待改项与 ULTE 统计索引均集中保存在本机应用数据目录的
        SQLite 数据库中，不会向任何被管理代码仓库写入额外文件。
      </p>

      {telemetryStatus && (
        <div
          data-testid="settings-ulte-telemetry-card"
          className="mb-4 space-y-2.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3.5 text-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-[var(--text-primary)]">
                ULTE 统一本地遥测引擎
              </span>
              <span className="rounded-full bg-[var(--surface-panel)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] ring-1 ring-[var(--border-hairline)]">
                {telemetryStatus.schemaVersion} · epoch #{telemetryStatus.epoch}
              </span>
              <span
                className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                  telemetryStatus.watcherActive
                    ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                    : "bg-[var(--surface-panel)] text-[var(--text-muted)]"
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    telemetryStatus.watcherActive ? "bg-emerald-500" : "bg-zinc-400"
                  }`}
                />
                {telemetryStatus.watcherActive ? "实时监听运行中" : "按需增量扫描"}
              </span>
            </div>
            <span className="font-mono text-[11px] text-[var(--text-muted)]">
              索引估算 {(telemetryStatus.estimatedBytes / 1024).toFixed(1)} KB
            </span>
          </div>

          <div className="grid grid-cols-2 gap-2 font-mono text-[11px] sm:grid-cols-3">
            <div className="rounded-lg border border-[var(--border-hairline)]/80 bg-[var(--surface-panel)] px-2.5 py-1.5">
              <div className="text-[10px] text-[var(--text-muted)]">Git 提交事实</div>
              <div className="mt-0.5 font-semibold text-[var(--text-primary)]">
                {telemetryStatus.gitReposIndexed} 仓 / {telemetryStatus.gitCommitsIndexed} 提交
              </div>
            </div>
            <div className="rounded-lg border border-[var(--border-hairline)]/80 bg-[var(--surface-panel)] px-2.5 py-1.5">
              <div className="text-[10px] text-[var(--text-muted)]">Claude JSONL</div>
              <div className="mt-0.5 font-semibold text-[var(--text-primary)]">
                {telemetryStatus.claudeFilesIndexed} 文件 / {telemetryStatus.claudeDailyRows} 日桶
              </div>
            </div>
            <div className="rounded-lg border border-[var(--border-hairline)]/80 bg-[var(--surface-panel)] px-2.5 py-1.5">
              <div className="text-[10px] text-[var(--text-muted)]">T3 Code</div>
              <div className="mt-0.5 font-semibold text-[var(--text-primary)]">
                {telemetryStatus.t3ThreadsIndexed} 线程
              </div>
            </div>
            <div className="rounded-lg border border-[var(--border-hairline)]/80 bg-[var(--surface-panel)] px-2.5 py-1.5">
              <div className="text-[10px] text-[var(--text-muted)]">Codex CLI</div>
              <div className="mt-0.5 font-semibold text-[var(--text-primary)]">
                {telemetryStatus.codexSessionsIndexed} 会话
              </div>
            </div>
            <div className="rounded-lg border border-[var(--border-hairline)]/80 bg-[var(--surface-panel)] px-2.5 py-1.5">
              <div className="text-[10px] text-[var(--text-muted)]">Antigravity</div>
              <div className="mt-0.5 font-semibold text-[var(--text-primary)]">
                {telemetryStatus.agySessionsIndexed} 会话
              </div>
            </div>
            <div className="rounded-lg border border-[var(--border-hairline)]/80 bg-[var(--surface-panel)] px-2.5 py-1.5">
              <div className="text-[10px] text-[var(--text-muted)]">cc-switch 网关</div>
              <div className="mt-0.5 font-semibold text-[var(--text-primary)]">
                {telemetryStatus.ccSwitchHourlyRows} 小时桶
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-[10.5px] text-[var(--text-muted)]">
            <span>
              {cacheStats
                ? `总缓存条目 ${cacheStats.rangeEntryCount + cacheStats.legacyEntryCount} 条 · 仅保存聚合摘要，重建或清空绝不影响原始日志与仓库`
                : "仅保存聚合摘要，重建或清空绝不影响原始日志与仓库"}
            </span>
            <button
              type="button"
              data-testid="settings-rebuild-telemetry-btn"
              disabled={rebuildingTelemetry || clearingCache}
              onClick={async () => {
                setRebuildingTelemetry(true);
                const t0 = performance.now();
                try {
                  const nextTele = await api.rebuildTelemetry(
                    draft.t3codeHomePath?.trim() || null
                  );
                  clearAllPageCaches();
                  setTelemetryStatus(nextTele);
                  const nextStats = await api.getTokenCacheStats().catch(() => null);
                  setCacheStats(nextStats);
                  const ms = Math.round(performance.now() - t0);
                  onToast(
                    `ULTE 遥测索引已重建（${ms} ms · ${nextTele.gitCommitsIndexed} 提交 / ${nextTele.claudeFilesIndexed} Claude / ${nextTele.t3ThreadsIndexed} T3）`,
                    "success"
                  );
                } catch (err) {
                  onToast(`重建遥测索引失败: ${String(err)}`, "error");
                } finally {
                  setRebuildingTelemetry(false);
                }
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent)] transition hover:brightness-105 disabled:opacity-50"
            >
              <RefreshCw className={`h-3 w-3 ${rebuildingTelemetry ? "animate-spin" : ""}`} />
              {rebuildingTelemetry ? "重建中..." : "重建遥测索引"}
            </button>
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2.5">
        <button
          type="button"
          onClick={handleExportBackup}
          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3.5 py-2 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
        >
          <Download className="h-3.5 w-3.5 text-[var(--accent)]" />
          导出 JSON 备份
        </button>
        <button
          type="button"
          onClick={handleImportBackup}
          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3.5 py-2 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
        >
          <Upload className="h-3.5 w-3.5 text-amber-500" />
          从 JSON 恢复备份
        </button>
        <button
          type="button"
          data-testid="settings-open-data-dir-btn"
          onClick={() =>
            api
              .openAppDataDir()
              .catch((err) => onToast(`打开目录失败: ${String(err)}`, "error"))
          }
          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3.5 py-2 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
        >
          <FolderOpen className="h-3.5 w-3.5 text-emerald-500" />
          打开数据目录
        </button>
        <button
          type="button"
          data-testid="settings-clear-token-cache-btn"
          disabled={clearingCache || rebuildingTelemetry}
          onClick={async () => {
            setClearingCache(true);
            try {
              const removed = await api.clearTokenUsageCache();
              clearAllPageCaches();
              const [nextStats, nextTele] = await Promise.all([
                api.getTokenCacheStats().catch(() => null),
                api.getTelemetryStatus().catch(() => null),
              ]);
              setCacheStats(nextStats);
              setTelemetryStatus(nextTele);
              onToast(
                removed > 0
                  ? `已清空 ${removed} 条本地遥测与 Token 缓存，下次访问复盘/热力图将自动重建`
                  : "本地遥测与 Token 缓存已是空的",
                "success"
              );
            } catch (err) {
              onToast(`清空缓存失败: ${String(err)}`, "error");
            } finally {
              setClearingCache(false);
            }
          }}
          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3.5 py-2 text-xs font-medium text-[var(--text-secondary)] hover:border-rose-500/35 hover:text-rose-600 disabled:opacity-50 dark:hover:text-rose-400"
        >
          <Trash2 className="h-3.5 w-3.5" />
          {clearingCache ? "清空中..." : "清空遥测与缓存"}
        </button>
      </div>
      <div className="mt-5 border-t border-[var(--border-hairline)] pt-4 text-xs">
        <div className="flex items-center justify-between">
          <h3 className="font-semibold">本地自动快照（保留 14 天）</h3>
          <button type="button" disabled={busy} onClick={() => void snapshot()}
            className="rounded-lg bg-[var(--accent-soft)] px-3 py-2 text-[var(--accent)] disabled:opacity-50">立即创建快照</button>
        </div>
        <p className="my-2 text-[var(--text-muted)]">每天首次启动时保存，保留最近 14 份自动快照。手动和还原前的快照会一直保留。</p>
        <div className="max-h-64 overflow-y-auto">
          {listError || (!list.length && "暂无快照")}
          {list.map((item) => (
            <div key={item.filename} title={item.path} className="flex items-center gap-3 border-b border-[var(--border-hairline)] py-2">
              <span>{item.kind === "auto" ? "自动" : "手动"} · {new Date(item.createdAt).toLocaleString()}</span>
              <span className="flex-1 text-[var(--text-muted)]">{item.projectCount} 项目 · {item.changeItemCount} 待办 · {item.progressCount} 进展 · {Math.ceil(item.sizeBytes / 1024)} KB</span>
              <button type="button" disabled={busy} className="text-[var(--accent)] disabled:opacity-50"
                onClick={() => onConfirm({
                  title: "还原本地快照", danger: true, confirmLabel: "确认还原",
                  description: "将用 " + item.filename + " 覆盖当前项目记录、待办、进展和设置。还原前会先创建安全快照，磁盘上的代码仓库不受影响。",
                  onConfirm: () => snapshot(item.filename),
                })}>还原</button>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
