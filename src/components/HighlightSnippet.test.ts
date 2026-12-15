import { describe, expect, it } from "vitest";
import { splitHighlightSegments } from "./HighlightSnippet";

describe("splitHighlightSegments", () => {
  it("highlights multi-term CJK and case-insensitive ASCII matches safely", () => {
    const segs = splitHighlightSegments(
      "排查 Codex 会话里关于账龄分析的 FTS5 索引问题",
      "codex 账龄"
    );
    const hits = segs.filter((s) => s.hit).map((s) => s.text);
    expect(hits).toEqual(["Codex", "账龄"]);
    expect(segs.map((s) => s.text).join("")).toBe(
      "排查 Codex 会话里关于账龄分析的 FTS5 索引问题"
    );
  });

  it("escapes regex metacharacters and handles empty query", () => {
    const segs = splitHighlightSegments("调用 foo.bar(1) 报错", "foo.bar(1)");
    expect(segs.filter((s) => s.hit).map((s) => s.text)).toEqual(["foo.bar(1)"]);

    const plain = splitHighlightSegments("无关键词", "   ");
    expect(plain).toEqual([{ text: "无关键词", hit: false }]);
  });
});
