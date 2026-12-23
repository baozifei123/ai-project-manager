import { Keyboard, X } from "lucide-react";
import { useEffect } from "react";

interface ShortcutItem {
  keys: string[];
  desc: string;
}

const GROUPS: { title: string; items: ShortcutItem[] }[] = [
  {
    title: "视图导航",
    items: [
      { keys: ["Ctrl", "K"], desc: "打开全局命令面板 / 快速跳转项目" },
      { keys: ["Ctrl", "1 ~ 5"], desc: "切换项目 / 会话 / 复盘与统计 / 扩展与工具 / 设置" },
      { keys: ["Alt", "1 / 2 / 3"], desc: "在复盘与统计页秒切：工作总览 / 排行榜 / AI 用量" },
      { keys: ["Ctrl", "B"], desc: "折叠或展开左侧导航栏" },
      { keys: ["Alt", "← / →"], desc: "页面与项目访问历史后退 / 前进" },
      { keys: ["/"], desc: "聚焦当前页面搜索框" },
      { keys: ["↑ / ↓", "J / K"], desc: "在项目列表快速上下切换右侧项目速览" },
      { keys: ["Enter"], desc: "进入当前锁定项目的完整详情页" },
      { keys: ["Esc"], desc: "关闭右侧项目速览，或在项目详情页一键返回项目列表" },
      { keys: ["?"], desc: "打开或关闭本快捷键速查表" },
    ],
  },
  {
    title: "高频效率操作",
    items: [
      { keys: ["Ctrl", "Shift", "N"], desc: "全局快速录入待改项" },
      { keys: ["Ctrl", "Z"], desc: "5 秒内一键撤销最近一次阶段/置顶/隐藏/勾选操作" },
      { keys: ["P / N"], desc: "项目列表锁定项目后：P 快捷置顶，N 为该项目速记待办" },
      { keys: ["Tab"], desc: "命令面板/轻浮窗中原地展开选中项目的专属动作" },
      { keys: ["@ / # / ?"], desc: "命令面板或轻浮窗输入 @项目 发 Prompt、# 记进展、? 四引擎全文搜" },
      { keys: ["+ / >"], desc: "命令面板输入 + @项目 内容 !高 速记待改，> 过滤全局命令" },
      { keys: ["Ctrl", "Enter"], desc: "命令面板中按项目默认引擎直接续聊" },
      { keys: ["Alt", "Enter"], desc: "命令面板中直接在编辑器打开选中项目" },
      { keys: ["右键行/卡"], desc: "打开项目快捷菜单（续聊 / 保护 / 隐藏 / 阶段）" },
    ],
  },
  {
    title: "系统级全局热键（最小化到托盘也可用）",
    items: [
      { keys: ["Alt", "Space"], desc: "瞬弹独立全局轻浮窗（秒搜项目/会话、Tab 项目动作、+ 速记，可在设置换绑）" },
      { keys: ["Alt", "Shift", "P"], desc: "一键唤起或隐藏主窗口" },
      { keys: ["Alt", "Shift", "H"], desc: "Agent 视图一键全局隐身 / 恢复（可在设置关闭）" },
    ],
  },
];

export function ShortcutHelpModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" || e.key === "?") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      data-testid="shortcut-help-modal"
      role="dialog"
      aria-modal="true"
      aria-label="快捷键速查表"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        className="pm-popover w-full max-w-xl overflow-hidden rounded-2xl border border-[var(--border-strong)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-5 py-3.5">
          <div className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
            <Keyboard className="h-4 w-4 text-[var(--accent)]" />
            <span>快捷键速查表</span>
          </div>
          <button
            type="button"
            data-testid="shortcut-help-close"
            onClick={onClose}
            className="rounded-lg p-1 text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
            aria-label="关闭"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="max-h-[70vh] space-y-5 overflow-y-auto px-5 py-4">
          {GROUPS.map((group) => (
            <section key={group.title}>
              <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                {group.title}
              </h3>
              <div className="divide-y divide-[var(--border-hairline)]/60 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)]/50">
                {group.items.map((item) => (
                  <div
                    key={item.desc}
                    className="flex items-center justify-between gap-3 px-3.5 py-2 text-xs"
                  >
                    <span className="text-[var(--text-secondary)]">
                      {item.desc}
                    </span>
                    <span className="flex shrink-0 items-center gap-1">
                      {item.keys.map((k) => (
                        <kbd
                          key={k}
                          className="rounded-md border border-[var(--border-strong)] bg-[var(--surface-panel)] px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-[var(--text-primary)] shadow-2xs"
                        >
                          {k}
                        </kbd>
                      ))}
                    </span>
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>

        <div className="flex items-center justify-between border-t border-[var(--border-hairline)] bg-[var(--surface-base)]/40 px-5 py-2.5 text-[11px] text-[var(--text-muted)]">
          <span>在任意非输入焦点下按 ? 可随时呼出</span>
          <span className="font-mono">Esc 关闭</span>
        </div>
      </div>
    </div>
  );
}
