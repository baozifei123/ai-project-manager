import type { ProjectView } from "../types";
import { projectTitle } from "../types";

export interface PromptTemplate {
  id: string;
  name: string;
  description?: string;
  content: string;
  builtin?: boolean;
  tags?: string[];
}

export const builtinTemplates: PromptTemplate[] = [
  { id: "review", name: "代码审查", content: "请只读审查 {{project}} 的未提交改动（{{dirty_files}}）。按严重程度列出可复现的问题、文件位置、影响和验证建议。没有发现问题时说明测试盲区。" },
  { id: "debug", name: "根因排错", content: "在 {{path}} 排查「{{focus}}」。先复现，沿调用链定位根因，给出证据和最小修复方案，再用回归测试验证。" },
  { id: "release", name: "发版前体检", content: "在 {{project}} 做发版前检查。核对版本号、依赖、迁移兼容性和待办（{{todos}}），运行测试与构建，列出发布阻塞项。不要提交或发布。" },
  { id: "tests", name: "补全单元测试", content: "结合 {{project}} 当前重点「{{focus}}」和变更文件（{{dirty_files}}），补充正常、边界和失败路径的单元测试。沿用现有框架并运行相关测试。" },
  { id: "refactor", name: "重构与清理", content: "检查 {{path}} 中与「{{focus}}」相关的重复逻辑和无用代码。先确认调用方和行为边界，小步重构，保持公开接口兼容并运行测试。" },
].map((item) => ({ ...item, builtin: true }));

type PromptContext = Partial<Record<"project" | "path" | "focus" | "todos" | "dirty_files", string | string[] | null>>;

export function renderPromptTemplate(content: string, ctx: PromptContext): string {
  return content.replace(/\{\{\s*(project|path|focus|todos|dirty_files)\s*\}\}/g, (_, key: keyof PromptContext) => {
    const value = ctx[key];
    return (Array.isArray(value) ? value.map((v) => v.trim()).filter(Boolean).join("、") : value?.trim()) || "暂无";
  });
}

export function templateLibrary(saved: PromptTemplate[]) {
  const map = new Map(builtinTemplates.map((item) => [item.id, item]));
  for (const item of saved) map.set(item.id, item);
  return [...map.values()];
}

export async function renderProjectPrompt(content: string, project: ProjectView, todos?: string[]) {
  const needsTodos = !todos && /\{\{\s*todos\s*\}\}/.test(content);
  const needsFiles = project.health.git.state === "dirty" && /\{\{\s*dirty_files\s*\}\}/.test(content);
  const { api } = await import("../api");
  const [detail, git] = await Promise.all([
    needsTodos ? api.getProjectDetail(project.id).catch(() => null) : null,
    needsFiles ? api.getGitWorkflow(project.id).catch(() => null) : null,
  ]);
  return renderPromptTemplate(content, {
    project: projectTitle(project),
    path: project.path,
    focus: project.currentFocus,
    todos: todos ?? detail?.changeItems.filter((item) => item.status === "open" || item.status === "in_progress").map((item) => item.title) ?? project.nextChange?.title,
    dirty_files: git?.changedFiles.map((file) => file.path) ?? (needsFiles ? "未能读取变更文件" : null),
  });
}
