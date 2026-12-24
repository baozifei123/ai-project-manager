export interface TranslatedError {
  /** Plain-language Chinese summary for end users. */
  summary: string;
  /** Raw technical error detail preserved for one-click copy / diagnostics. */
  detail: string;
  /** True when the operation was intentionally cancelled by the user. */
  isCancelled: boolean;
}

function extractRawError(err: unknown): string {
  if (err == null) return "";
  if (typeof err === "string") return err.trim();
  if (err instanceof Error) return (err.message || String(err)).trim();
  if (typeof err === "object" && "message" in err && typeof (err as { message: unknown }).message === "string") {
    return ((err as { message: string }).message).trim();
  }
  return String(err).trim();
}

const ERROR_RULES: Array<{ test: RegExp; summary: string }> = [
  {
    test: /database is locked|SQLITE_BUSY|database table is locked/i,
    summary: "本地数据库正被占用（如另一窗口或 aipm CLI 正在写入），请稍后重试",
  },
  {
    test: /os error 5\b|access is denied|permission denied|EACCES|EPERM/i,
    summary: "没有权限访问目标文件或目录，请检查文件夹权限或是否以受限权限运行",
  },
  {
    test: /os error 32\b|being used by another process|EBUSY|sharing violation/i,
    summary: "目标文件正被其他程序占用，请先关闭相关程序后再重试",
  },
  {
    test: /os error 2\b|os error 3\b|cannot find the (file|path)|no such file or directory|ENOENT|NotFound/i,
    summary: "找不到目标目录或可执行文件，请检查路径是否已移动或删除",
  },
  {
    test: /not a git repository|unable to access.*\.git/i,
    summary: "目标目录尚未初始化 Git 仓库或 .git 元数据损坏",
  },
  {
    test: /timed out|timeout|ETIMEDOUT/i,
    summary: "操作响应超时，请检查磁盘负载或目标进程是否卡顿后重试",
  },
  {
    test: /connection refused|ECONNREFUSED|failed to connect|dns error|network/i,
    summary: "无法连接到本地服务或网络，请确认目标程序已启动",
  },
  {
    test: /invalid json|expected value at line|toml parse|syntax error|JSON\.parse/i,
    summary: "配置文件格式解析失败，请检查 JSON / TOML 语法是否完整",
  },
  {
    test: /no space left|os error 112\b|ENOSPC/i,
    summary: "磁盘剩余空间不足，请清理空间后再试",
  },
];

/**
 * Translate a raw Rust/Tauri/OS/CLI error into plain Chinese while keeping the
 * original technical string intact for copyable diagnostics.
 */
export function translateError(err: unknown, actionLabel?: string): TranslatedError {
  const raw = extractRawError(err);
  if (raw === "SCAN_CANCELLED" || /SCAN_CANCELLED/i.test(raw)) {
    return {
      summary: "已取消扫描",
      detail: raw,
      isCancelled: true,
    };
  }

  for (const rule of ERROR_RULES) {
    if (rule.test.test(raw)) {
      return {
        summary: actionLabel ? `${actionLabel}：${rule.summary}` : rule.summary,
        detail: raw,
        isCancelled: false,
      };
    }
  }

  // If the backend already returned a clean Chinese message without raw Rust/OS noise, keep it directly.
  const looksChineseFriendly =
    /[\u4e00-\u9fa5]/.test(raw) &&
    raw.length <= 90 &&
    !/\b(os error|panicked at|thread '|stack backtrace|SQLITE_|Error:)\b/i.test(raw);

  if (looksChineseFriendly) {
    return {
      summary: actionLabel && !raw.startsWith(actionLabel) ? `${actionLabel}：${raw}` : raw,
      detail: raw,
      isCancelled: false,
    };
  }

  const fallback = actionLabel
    ? `${actionLabel}未完成，请稍后重试（可复制技术详情排查）`
    : "操作未完成，请稍后重试（可复制技术详情排查）";
  return {
    summary: fallback,
    detail: raw || "未知错误",
    isCancelled: false,
  };
}

/**
 * Normalize an arbitrary error toast string (e.g. `扫描项目失败: os error 5`) into
 * a human-readable summary plus optional copyable technical detail.
 */
export function normalizeErrorToast(
  text: string,
  explicitDetail?: string
): { text: string; detail?: string } {
  const trimmed = text.trim();
  if (explicitDetail && explicitDetail.trim()) {
    return { text: trimmed, detail: explicitDetail.trim() };
  }
  const prefixMatch = trimmed.match(/^([^:：]{2,24})[:：]\s*([\s\S]+)$/);
  const translated = prefixMatch
    ? translateError(prefixMatch[2], prefixMatch[1].trim())
    : translateError(trimmed);

  // Show copyable technical detail whenever translation changed the message or raw looks technical
  const hasTechnicalNoise =
    translated.summary !== trimmed ||
    /\b(os error|sqlite|error:|failed|exception|enoent|eacces|ebusy|stderr|exit code|panic)\b/i.test(
      trimmed
    );
  return {
    text: translated.summary,
    detail: hasTechnicalNoise ? trimmed : undefined,
  };
}
