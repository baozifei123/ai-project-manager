import { projectTitle, type ProjectView } from "../types";

export function buildCreateCompanionCliPrompt(project: ProjectView): string {
  const name = projectTitle(project);
  return [
    `请为项目「${name}」（目录：\`${project.path}\`）设计并实现一个无头伴生命令行工具（CLI），供 AI Agent 和终端脚本直接调用：`,
    "",
    "1. **复用项目核心逻辑与本地数据层**：不要另起一套存储，直接读写本项目现有数据库/文件；",
    "2. **Agent 友好输出规范**：",
    "   - 所有子命令支持 `--json` 结构化输出（统一包含 `ok: true|false` 字段）；",
    "   - 批量或不可逆写操作必须支持 `--dry-run` 预演；",
    "   - 支持 `--version` 与分层 `--help`；",
    "3. **安装到本机 PATH**：提供可重复执行的一键安装/重装命令（将可执行文件或包装脚本安装到 `%USERPROFILE%\\.local\\bin`）；",
    "4. **配套全局 Skill**：在 `%USERPROFILE%\\.cc-switch\\skills\\<skill-name>\\SKILL.md` 同步创建简明调用手册，列出高频命令与安全护栏。",
    "",
    "请先调研当前仓库架构给出简短方案，确认入口命名后再实现并自测 `--help`、`--version` 与核心 `--json` 命令。",
  ].join("\n");
}

export function buildCreateCliSkillPrompt(
  project: ProjectView,
  command: string,
  suggestedSkillName?: string | null
): string {
  const name = projectTitle(project);
  const skillDirName = (suggestedSkillName?.trim() || `${command.trim()}-cli`)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-");
  return [
    `请为项目「${name}」（目录：\`${project.path}\`）的伴生命令行 \`${command}\` 编写/更新配套的 Agent Skill：`,
    "",
    `1. 先运行 \`${command} --help\` 及核心子命令帮助，并对照项目源码核实所有真实参数、\`--json\` / \`--dry-run\` 行为与安全边界；`,
    `2. 在 \`C:\\Users\\baozi\\.cc-switch\\skills\\${skillDirName}\\SKILL.md\` 编写精炼实用的 Skill 文档（含准确的 frontmatter \`name\` / \`description\` 触发条件、分级安全护栏、高频命令速查）；`,
    "3. 完成后汇报触发词与覆盖的子命令，不要虚构未实现的命令或参数。",
  ].join("\n");
}

export function buildSyncCliSkillPrompt(
  project: ProjectView,
  command: string,
  skillPath: string
): string {
  const name = projectTitle(project);
  return [
    `项目「${name}」（目录：\`${project.path}\`）的伴生 CLI \`${command}\` 已更新，但配套 Skill 文档可能已落后，请同步核对并更新：`,
    "",
    `1. 先读取现有 Skill：\`${skillPath}\`；`,
    `2. 运行 \`${command} --help\` 以及主要子命令的 \`--help\`，并对照项目近期代码改动，找出新增、修改或废弃的子命令、参数、输出字段与安全护栏；`,
    `3. 增量更新 \`${skillPath}\`，保持简洁准确，严禁虚构不存在的参数或子命令；`,
    "4. 完成后简要列出本次同步了哪些命令或参数差异。",
  ].join("\n");
}
