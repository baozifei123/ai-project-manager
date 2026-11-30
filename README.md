<p align="center">
  <img src="public/brand-icon.svg" width="84" height="84" alt="AI 项目管理器 Logo" />
</p>

<h1 align="center">AI 项目管理器</h1>

<p align="center">
  面向本地 AI 编程工作流的桌面项目总控台 · Tauri 2 + React 19 + Rust + SQLite + MCP
</p>

---

## 简介

当你同时用 Claude Code、Codex 等 AI 编码助手推进几十个本地项目时，常见痛点是：**项目散落各目录、待改需求记在脑子里、`CLAUDE.md` 久未同步、Agent View 卡片爆满、Token 消耗缺乏按项目维度的复盘**。

**AI 项目管理器**是一个**纯本地、零云端上传**的 Windows 桌面应用（内置独立 `stdio` MCP Server），将多项目管理、待改需求池、AI 配置治理、Agent 会话隐身保险箱与 Token 消耗分析收拢到一个轻量原生客户端中。

## 核心能力

### 1. 项目总览与高效管理
- **2 行极简顶栏 + 筛选/显示双面板**：统一视角条（`全部 / 进行中 / 对话中 / 需维护 / 沉睡` + 自定义保存视图），支持按阶段、标签、Agent 状态、开发与交付健康项组合筛选。
- **多视图与手动排布**：表格视图（自适应列宽、列显隐、手动拖拽排序、右键移位）、卡片视图与 4 维度拖拽看板（阶段 / 优先级 / 自定义分组 / 类型）。
- **项目标签与快速操作**：彩色 `#标签` 一键筛选与行内快速打标；一键续聊 Claude（`--continue`）、打开编辑器/终端/目录、快速记待改、批量操作模式（`Esc` 秒退）。

### 2. 待改需求池与执行闭环
- **全流程需求管理**：项目工作台与全局待改池双向联动，支持手动拖拽排优、一键设为「下一步」、圆形按钮一键完成（5 秒 Toast 撤销）、批量完成与行内编辑。
- **直启 Claude 执行**：勾选多条待改项后一键生成结构化 Prompt 或直接拉起终端让 Claude 执行。

### 3. 全景 AI 配置 & 工具工作台
- **3 层配置优先级视图**：清晰呈现 `项目本机 (.claude/settings.local.json) > 项目共享 (.claude/settings.json) > 全局 (~/.claude/settings.json)`，默认写入本机私有层，写前自动 `.ai-pm.bak` 备份且拒绝覆盖损坏 JSON。
- **统一治理面板**：MCP 服务管理（凭据脱敏展示）、插件 3 层开关与恢复继承、Skills / Agents / Commands / Workflows 能力库导入与模板创建、Hooks 脱敏预览、指令与 `.claude/rules/` 规则管理。
- **AI Init 滞后感知**：基于提交数、改动文件数与核心清单变更自动提示 `CLAUDE.md` 滞后，支持一键增量刷新 Prompt 或「确认仍有效」消警。

### 4. Agent 隐身保险箱
- **安全收纳非活跃会话**：将暂不关注的 Agent View 卡片移入本地保险箱（仅迁移卡片索引，绝不删除 `~/.claude/projects/*.jsonl` 真实对话历史），支持随时一键恢复。
- **置顶、保护与智能隐身**：会话置顶、项目级/会话级防隐身保护、按超时与每项目保留条数的智能隐身预览及自动执行。

### 5. 今日聚焦、Token 分析与进展复盘
- **多数据源 Token 分析**：优先只读读取本地 `cc-switch` 数据库并兼容回退 Claude 本地 JSONL 日志，支持 `当天 / 近 24h 小时柱状图 / 近 14 天 / 近 30 天 / 全部 / 自定义`、多工具占比条、按项目下钻与单日明细固定。
- **周期进展复盘**：自动汇总提交、已完成待改项与 Token 统计，提供分栏 Markdown 实时预览与一键复制。

### 6. 内置 MCP Bridge（`ai-pm-mcp`）
- 打包内置独立 `ai-pm-mcp.exe`，支持在设置页一键注册到 Claude Code，让 AI 助手直接查询/登记项目待改项与进展记录。

## 隐私与安全边界

- **100% 本地存储**：所有元数据存于本机 AppData SQLite，不采集、不上传任何代码或配置。
- **凭据脱敏与防覆盖**：展示 MCP / Hooks 时自动脱敏密钥与令牌；表单草稿仅存内存、绝不写入 `localStorage`；写 JSON 前严格校验并自动备份。
- **无损目录操作**：从管理器移除项目绝不删除磁盘上的源代码目录。

## 本地开发与构建

### 环境要求
- Node.js 20+ 与 `pnpm`
- Rust 工具链（`rustup` / `cargo`）
- Windows 10/11（WebView2 + NSIS，用于打包 Windows 安装程序）

### 常用命令

```bash
# 安装前端依赖
pnpm install

# 启动 Tauri 桌面开发模式
pnpm tauri dev

# 类型检查与前端单元测试
pnpm run typecheck
pnpm test

# Rust 静态检查与单元测试
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml

# 构建 Windows NSIS 安装程序（含 ai-pm-mcp.exe）
pnpm run build:installer
```

## 架构文档

- 领域术语表：[GLOSSARY.md](GLOSSARY.md)
- 架构决策记录（ADR）：
  - [0001 — 本地集中式存储](docs/adr/0001-centralized-local-storage.md)
  - [0002 — Tauri 桌面架构](docs/adr/0002-tauri-desktop-architecture.md)
  - [0003 — 独立 stdio MCP 桥接](docs/adr/0003-standalone-stdio-mcp-bridge.md)

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
