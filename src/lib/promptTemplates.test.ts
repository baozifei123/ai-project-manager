import { describe, expect, it } from "vitest";
import { builtinTemplates, renderPromptTemplate, templateLibrary } from "./promptTemplates";

describe("提示词模板", () => {
  it("替换五种变量、重复项和带空格的变量", () => {
    expect(renderPromptTemplate("{{project}} {{ path }} {{focus}} {{todos}} {{dirty_files}} {{project}}", {
      project: "示例", path: "E:\\demo", focus: "发版", todos: ["测试", "文档"], dirty_files: ["a.ts", "b.ts"],
    })).toBe("示例 E:\\demo 发版 测试、文档 a.ts、b.ts 示例");
  });
  it("空值使用占位说明，不递归展开用户文本", () => {
    expect(renderPromptTemplate("{{project}}/{{focus}}/{{todos}}/{{dirty_files}}", {
      project: "{{focus}}", focus: "  ", todos: [], dirty_files: null,
    })).toBe("{{focus}}/暂无/暂无/暂无");
  });
  it("覆盖内置模板、添加和移除自定义模板时保留内置原件", () => {
    const custom = { id: "x", name: "自定义", content: "test" };
    const list = templateLibrary([{ ...builtinTemplates[0], name: "修改" }, custom]);
    expect(list[0].name).toBe("修改");
    expect(list.at(-1)).toEqual(custom);
    expect(templateLibrary([])[0].name).toBe("代码审查");
    expect(new Set(list.map((v) => v.id)).size).toBe(builtinTemplates.length + 1);
  });
});
