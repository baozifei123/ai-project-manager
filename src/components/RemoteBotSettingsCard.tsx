import { listen } from "@tauri-apps/api/event";
import {
  Bell,
  CheckCircle2,
  Link2Off,
  Loader2,
  MessageSquare,
  Save,
  Send,
  ShieldCheck,
  Smartphone,
  Wifi,
  WifiOff,
} from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../api";
import type { RemoteBotConfig, RemoteBotStatus } from "../types";

const DEFAULT_BOT_CONFIG: RemoteBotConfig = {
  feishuEnabled: false,
  feishuAppId: "",
  feishuAppSecret: "",
  feishuDomain: "feishu",
  feishuBoundOpenId: "",
  feishuBoundChatId: "",
  webhookEnabled: false,
  webhookUrl: "",
  notifyOnBlocked: true,
  notifyOnCompleted: true,
};

export function RemoteBotSettingsCard({
  onToast,
}: {
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [cfg, setCfg] = useState<RemoteBotConfig>(DEFAULT_BOT_CONFIG);
  const [status, setStatus] = useState<RemoteBotStatus | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState<"feishu" | "webhook" | null>(null);
  const [showGuide, setShowGuide] = useState(false);

  const loadAll = async () => {
    try {
      const [c, st] = await Promise.all([
        api.getRemoteBotConfig(),
        api.getRemoteBotStatus(),
      ]);
      setCfg(c);
      setStatus(st);
    } catch {
      // ignore initial load race
    }
  };

  useEffect(() => {
    loadAll();
    let unlisten: (() => void) | null = null;
    listen<RemoteBotStatus>("remote-bot-status-changed", (ev) => {
      if (ev.payload) {
        setStatus(ev.payload);
        setCfg((prev) => ({
          ...prev,
          feishuBoundOpenId: ev.payload.feishuBoundOpenId ?? prev.feishuBoundOpenId,
          feishuBoundChatId: ev.payload.feishuBoundChatId ?? prev.feishuBoundChatId,
        }));
      }
    })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {});
    return () => {
      if (unlisten) unlisten();
    };
  }, []);

  const handleSave = async (nextCfg: RemoteBotConfig = cfg) => {
    setSaving(true);
    try {
      const saved = await api.saveRemoteBotConfig(nextCfg);
      setCfg(saved);
      const st = await api.getRemoteBotStatus();
      setStatus(st);
      onToast("手机提醒与远程机器人配置已保存", "success");
    } catch (err) {
      onToast(`保存配置失败: ${String(err)}`, "error");
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async (channel: "feishu" | "webhook") => {
    setTesting(channel);
    try {
      await api.saveRemoteBotConfig(cfg);
      const msg = await api.testRemoteBotNotification(channel);
      onToast(msg, "success");
      const st = await api.getRemoteBotStatus();
      setStatus(st);
    } catch (err) {
      onToast(String(err), "error");
    } finally {
      setTesting(null);
    }
  };

  const handleClearBinding = async () => {
    try {
      const saved = await api.clearFeishuBinding();
      setCfg(saved);
      const st = await api.getRemoteBotStatus();
      setStatus(st);
      onToast("已解除飞书绑定，请在飞书重新发送 /bind", "info");
    } catch (err) {
      onToast(`解绑失败: ${String(err)}`, "error");
    }
  };

  const stateBadge = (() => {
    const s = status?.feishuState ?? "disabled";
    if (s === "connected") {
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
          <Wifi className="h-3 w-3" />
          飞书长连接在线
        </span>
      );
    }
    if (s === "connecting" || s === "reconnecting") {
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-sky-500/15 px-2.5 py-0.5 text-[11px] font-medium text-sky-700 dark:text-sky-300">
          <Loader2 className="h-3 w-3 animate-spin" />
          {s === "connecting" ? "正在连接飞书…" : "重连飞书中…"}
        </span>
      );
    }
    if (s === "error") {
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/15 px-2.5 py-0.5 text-[11px] font-medium text-rose-700 dark:text-rose-300">
          <WifiOff className="h-3 w-3" />
          连接异常
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-[var(--surface-base)] px-2.5 py-0.5 text-[11px] text-[var(--text-muted)]">
        <WifiOff className="h-3 w-3" />
        未启用
      </span>
    );
  })();

  const isBound = Boolean(
    cfg.feishuBoundOpenId.trim() || status?.feishuBoundOpenId?.trim()
  );

  return (
    <section
      data-testid="remote-bot-settings-card"
      className="max-w-3xl space-y-4 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <Smartphone className="h-4 w-4 text-sky-500" />
            <h2 className="text-sm font-semibold text-[var(--text-primary)]">
              手机提醒与远程双向回复（飞书长连接 + 通用 Webhook）
            </h2>
          </div>
          <p className="mt-1 text-xs text-[var(--text-muted)]">
            100% 兼容 cc-switch 与内网电脑（无需公网 IP / 服务器）。Claude 卡在等待确认或执行完成时自动推手机；通过飞书可直接引用回复续聊原会话。
          </p>
        </div>
        {stateBadge}
      </div>

      {/* Trigger switches */}
      <div className="flex flex-wrap items-center gap-4 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3.5 py-2.5 text-xs">
        <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-secondary)]">
          <Bell className="h-3.5 w-3.5 text-amber-500" />
          自动推送时机：
        </span>
        <label className="inline-flex cursor-pointer items-center gap-1.5 text-[var(--text-primary)]">
          <input
            type="checkbox"
            checked={cfg.notifyOnBlocked}
            onChange={(e) =>
              setCfg((prev) => ({ ...prev, notifyOnBlocked: e.target.checked }))
            }
            className="h-3.5 w-3.5 rounded accent-amber-500"
          />
          进入等待确认 (blocked)
        </label>
        <label className="inline-flex cursor-pointer items-center gap-1.5 text-[var(--text-primary)]">
          <input
            type="checkbox"
            checked={cfg.notifyOnCompleted}
            onChange={(e) =>
              setCfg((prev) => ({
                ...prev,
                notifyOnCompleted: e.target.checked,
              }))
            }
            className="h-3.5 w-3.5 rounded accent-emerald-600"
          />
          任务完成（附零 Token 结论摘要）
        </label>
      </div>

      {/* Feishu Long-Connection Bidirectional Bot */}
      <div className="space-y-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="flex cursor-pointer items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
            <input
              type="checkbox"
              data-testid="feishu-bot-enabled-toggle"
              checked={cfg.feishuEnabled}
              onChange={(e) =>
                setCfg((prev) => ({ ...prev, feishuEnabled: e.target.checked }))
              }
              className="h-4 w-4 rounded accent-sky-600"
            />
            <MessageSquare className="h-3.5 w-3.5 text-sky-500" />
            启用飞书长连接双向机器人（支持手机回消息续聊）
          </label>
          <button
            type="button"
            onClick={() => setShowGuide((v) => !v)}
            className="text-[11px] text-sky-600 hover:underline dark:text-sky-400"
          >
            {showGuide ? "收起 3 步配置指南" : "查看 3 步配置指南"}
          </button>
        </div>

        {showGuide && (
          <div className="rounded-lg border border-sky-200/70 bg-sky-50/70 p-3 text-[11px] leading-relaxed text-sky-950 dark:border-sky-800/60 dark:bg-sky-950/30 dark:text-sky-200">
            <div className="font-semibold">飞书自建应用 3 步开通（个人免费）：</div>
            <ol className="mt-1 list-decimal space-y-0.5 pl-4">
              <li>
                登录飞书开放平台创建企业自建应用 → 在「添加应用能力」启用
                <b>机器人</b>，在「权限管理」开通 <code>im:message</code>、
                <code>im:message:send_as_bot</code>、<code>im:message.p2p_msg:readonly</code>。
              </li>
              <li>
                在「事件与回调」选择 <b>使用长连接接收事件</b>，添加事件{" "}
                <code>im.message.receive_v1</code>，发布一个应用版本并启用。
              </li>
              <li>
                将 <b>App ID / App Secret</b> 填入下方点击「保存并重连」，看到右上角变绿「飞书长连接在线」后，在飞书里私聊该机器人发送{" "}
                <code>/bind</code> 即锁定仅响应你本人。
              </li>
            </ol>
          </div>
        )}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
              飞书 App ID
            </label>
            <input
              type="text"
              data-testid="feishu-app-id-input"
              value={cfg.feishuAppId}
              onChange={(e) =>
                setCfg((prev) => ({ ...prev, feishuAppId: e.target.value }))
              }
              placeholder="cli_xxxxxxxxxxxxxxxx"
              className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-sky-500"
            />
          </div>
          <div>
            <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
              飞书 App Secret
            </label>
            <input
              type="password"
              data-testid="feishu-app-secret-input"
              value={cfg.feishuAppSecret}
              onChange={(e) =>
                setCfg((prev) => ({ ...prev, feishuAppSecret: e.target.value }))
              }
              placeholder="••••••••••••••••••••"
              className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-sky-500"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div className="flex items-center gap-2">
            <span className="text-[var(--text-muted)]">服务区：</span>
            <select
              value={cfg.feishuDomain}
              onChange={(e) =>
                setCfg((prev) => ({
                  ...prev,
                  feishuDomain: e.target.value === "lark" ? "lark" : "feishu",
                }))
              }
              className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-[11px] text-[var(--text-primary)] outline-none"
            >
              <option value="feishu">飞书中国版 (open.feishu.cn)</option>
              <option value="lark">Lark 国际版 (open.larksuite.com)</option>
            </select>
          </div>

          <div className="flex items-center gap-2">
            {isBound ? (
              <>
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-emerald-700 dark:text-emerald-300">
                  <CheckCircle2 className="h-3 w-3" />
                  已绑定主人 ({(cfg.feishuBoundOpenId || status?.feishuBoundOpenId || "").slice(0, 12)}…)
                </span>
                <button
                  type="button"
                  onClick={handleClearBinding}
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--surface-panel)] hover:text-rose-600"
                >
                  <Link2Off className="h-3 w-3" />
                  解绑
                </button>
              </>
            ) : (
              <span className="text-amber-600 dark:text-amber-400">
                未绑定主人：连接上线后请在飞书给机器人发送 <code>/bind</code>
              </span>
            )}
          </div>
        </div>

        {status?.feishuLastError && (
          <div className="rounded-md border border-rose-200 bg-rose-50/70 px-3 py-1.5 text-[11px] text-rose-700 dark:border-rose-800/60 dark:bg-rose-950/30 dark:text-rose-300">
            {status.feishuLastError}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <button
            type="button"
            disabled={saving}
            onClick={() => handleSave()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-sky-700 disabled:opacity-60"
          >
            <Save className="h-3.5 w-3.5" />
            {saving ? "保存中…" : "保存并应用"}
          </button>
          <button
            type="button"
            disabled={testing !== null || !cfg.feishuAppId.trim()}
            onClick={() => handleTest("feishu")}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] transition hover:bg-[var(--surface-base)] disabled:opacity-50"
          >
            <Send className="h-3.5 w-3.5" />
            {testing === "feishu" ? "发送中…" : "测试飞书推送"}
          </button>
          {status && (status.sentCount > 0 || status.receivedCount > 0) && (
            <span className="ml-auto text-[11px] text-[var(--text-muted)]">
              本次运行：已推 {status.sentCount} 条 · 已收 {status.receivedCount} 条
            </span>
          )}
        </div>
      </div>

      {/* Generic One-Way Webhook Fallback */}
      <div className="space-y-2.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-4">
        <label className="flex cursor-pointer items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
          <input
            type="checkbox"
            data-testid="generic-webhook-enabled-toggle"
            checked={cfg.webhookEnabled}
            onChange={(e) =>
              setCfg((prev) => ({ ...prev, webhookEnabled: e.target.checked }))
            }
            className="h-4 w-4 rounded accent-sky-600"
          />
          启用通用单向 Webhook 兜底（自动识别企微 / 飞书群机器人 / 钉钉 / Bark）
        </label>
        <div className="flex flex-wrap gap-2">
          <input
            type="url"
            data-testid="generic-webhook-url-input"
            value={cfg.webhookUrl}
            onChange={(e) =>
              setCfg((prev) => ({ ...prev, webhookUrl: e.target.value }))
            }
            placeholder="https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=... 或 Bark / 飞书群 Webhook URL"
            className="min-w-0 flex-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-sky-500"
          />
          <button
            type="button"
            disabled={testing !== null || !cfg.webhookUrl.trim()}
            onClick={() => handleTest("webhook")}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] transition hover:bg-[var(--surface-base)] disabled:opacity-50"
          >
            <Send className="h-3.5 w-3.5" />
            {testing === "webhook" ? "测试中…" : "测试 Webhook"}
          </button>
        </div>
      </div>

      <div className="flex items-start gap-2 rounded-lg bg-[var(--surface-base)] px-3 py-2 text-[11px] text-[var(--text-muted)]">
        <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
        <span>
          安全边界：App Secret 与 Webhook 地址仅存于本机 SQLite，不会写入代码仓库或 JSON 备份文件；远程指令严格校验本人白名单且沿用本机 Claude 权限策略，不会绕过危险命令审批。
        </span>
      </div>
    </section>
  );
}
