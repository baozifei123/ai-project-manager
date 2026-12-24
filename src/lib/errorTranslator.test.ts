import { describe, expect, it } from "vitest";
import { normalizeErrorToast, translateError } from "./errorTranslator";

describe("translateError", () => {
  it("recognizes cooperative scan cancellation", () => {
    const res = translateError("SCAN_CANCELLED", "扫描项目失败");
    expect(res.isCancelled).toBe(true);
    expect(res.summary).toBe("已取消扫描");
    expect(res.detail).toBe("SCAN_CANCELLED");
  });

  it("translates SQLite lock errors into plain Chinese while preserving raw detail", () => {
    const raw = "SqliteFailure(Error { code: DatabaseBusy }, Some(\"database is locked\"))";
    const res = translateError(raw, "扫描项目失败");
    expect(res.isCancelled).toBe(false);
    expect(res.summary).toContain("本地数据库正被占用");
    expect(res.summary).toContain("扫描项目失败");
    expect(res.detail).toBe(raw);
  });

  it("translates Windows access denied errors", () => {
    const raw = "Access is denied. (os error 5)";
    const res = translateError(raw, "写入配置失败");
    expect(res.summary).toContain("没有权限访问");
    expect(res.detail).toBe(raw);
  });

  it("preserves clean Chinese backend messages without double-wrapping", () => {
    const res = translateError("目录不存在，请先检查路径", "添加项目");
    expect(res.summary).toBe("添加项目：目录不存在，请先检查路径");
    expect(res.detail).toBe("目录不存在，请先检查路径");
  });

  it("falls back gracefully for opaque English technical errors", () => {
    const raw = "thread 'tokio-runtime-worker' panicked at src/scanner.rs:42";
    const res = translateError(raw, "扫描项目");
    expect(res.summary).toContain("可复制技术详情");
    expect(res.detail).toBe(raw);
  });

  it("normalizes prefixed raw error toast strings into plain text + copyable detail", () => {
    const raw = "扫描项目失败: Access is denied. (os error 5)";
    const res = normalizeErrorToast(raw);
    expect(res.text).toContain("扫描项目失败");
    expect(res.text).toContain("没有权限访问");
    expect(res.detail).toBe(raw);
  });
});
