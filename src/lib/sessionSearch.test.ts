import { describe, expect, it } from "vitest";
import { isShortSearch, searchHint } from "./sessionSearch";

describe("session search", () => {
  it("counts Unicode code points and checks each search term", () => {
    for (const q of ["项", " 项目 ", "🪐星", "项目 管理"]) expect(isShortSearch(q)).toBe(true);
    for (const q of [" ", "项目管", "ab const", "🪐星球"]) expect(isShortSearch(q)).toBe(false);
  });
  it("distinguishes metadata, deep and capped results", () => {
    expect(searchHint(true, false, false)).toContain("3 字");
    expect(searchHint(true, true, false)).toContain("近期正文");
    expect(searchHint(false, false, true)).toContain("优先");
    expect(searchHint(false, false, false)).toBe("");
  });
});
