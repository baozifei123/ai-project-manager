# AI 项目管理器 (AI Project Manager)

面向本地 AI 编程工作流的项目总控台，用于观测各本地代码仓库的 AI 工程基建状态，并集中管理项目进度与待改需求。

## Language

### 项目发现与边界

**Project（项目）**:
被管理器纳入追踪的单个本地代码目录，既可以来自自动扫描发现，也可以由用户手动注册；支持自定义显示别名与标签，路径失效时标记为 `Missing` 并保留其历史数据。
_Avoid_: Repo、Folder、Workspace、仓库、目录

**Scan Root（扫描根目录）**:
用户配置的父级目录路径，管理器对其直接一级子目录执行自动发现以识别候选 Project。
_Avoid_: Watch Folder、Root Path、监控目录

**Ignored Directory（忽略目录）**:
位于 Scan Root 下、但被用户显式排除在 Project 列表之外的非项目或临时子目录。
_Avoid_: Hidden Folder、Blacklist、隐藏目录

### 工程基建观测

**Engineering Health（工程健康度）**:
对单个 Project 的 AI 编程基础设施状态的只读观测快照，覆盖 Git、AI Init 与 CodeGraph 三个维度及其基础健康指标。
_Avoid_: Status、Check Result、基建状态

**AI Init Status（AI 初始化状态）**:
表示 Project 是否具备 AI 协作上下文入口（`CLAUDE.md` 或 `AGENTS.md`），并与 `.claude/` 配置目录及项目级 `worktree.bgIsolation` 生效值（按 `.claude/settings.local.json` 优先于 `.claude/settings.json` 解析）分别表达。
_Avoid_: Init Flag、Claude Config

**CodeGraph Status（CodeGraph 状态）**:
表示 Project 是否已建立 `.codegraph/` 索引，以及索引相对该项目最近一次 Git 提交的时效状态（已索引 / 索引滞后 / 未建索引）。
_Avoid_: Index Status、Graph State

**Git Status（Git 状态）**:
表示 Project 是否已初始化 Git，以及工作区洁净度（干净 / 有未提交改动）、当前分支、未提交变更数量与远程仓库关联状态。
_Avoid_: VCS State、Repo Status

### 进度与需求追踪

**Lifecycle Stage（项目阶段）**:
Project 当前所处的宏观推进阶段，固定为六档：`Inbox`（待整理）、`Idea`（构思中）、`Active`（开发中）、`Maintained`（维护中）、`Paused`（已暂停）、`Archived`（已归档）。
_Avoid_: Project Status、Phase、进度状态

**Current Focus（当前焦点）**:
每个 Project 置顶的一句简短说明，记录当下正在推进的核心目标或明确下一步。
_Avoid_: Next Step、Pinned Note、摘要

**Progress Entry（进度日志）**:
附属于某个 Project 的按时间排列的推进记录，用于沉淀阶段性完成情况或关键上下文。
_Avoid_: Log、Note、Activity、备注

**Change Item（待改项）**:
附属于某个 Project 的单条独立需求、缺陷修复或体验优化事项，拥有类型（`Feature`/`Bug`/`Polish`/`Chore`）、优先级（`High`/`Medium`/`Low`）、标签与四态流转（`Open` / `In Progress` / `Done` / `Dropped`）。
_Avoid_: Todo、Issue、Ticket、Note、需求笔记

**Global Change Pool（全局待改池）**:
跨所有 Project 汇总未完成 Change Item 的统一视图，用于按优先级统筹全局待办而不遗漏单个项目。
_Avoid_: Global Todo、All Issues、任务总表

**Planning Artifact（规划文件）**:
Project 目录中已存在的外部 AI 规划文件（如 `task_plan.md`、`progress.md`、`openspec/`），由管理器只读识别与展示，不反向写入。
_Avoid_: Project Docs、External Plan

**Prompt Bundle（指令打包）**:
将选中的一个或多个 Change Item 与对应 Project 的 Current Focus、工程上下文组合而成的结构化文本，供用户一键复制后交给 AI 编程助手执行。
_Avoid_: Copy Text、AI Message、Prompt Template

### Claude 生态与双向联动

**Project Skill（项目技能）**:
存放在单个 Project 的 `.claude/skills/` 目录下、包含 `SKILL.md` 的项目专属技能副本，与全局 `~/.claude/skills/` 技能库相互独立。
_Avoid_: Local Plugin、Skill Link

**MCP Scope Profile（MCP 作用域配置）**:
单个 Project 实际生效的 MCP 视图，由全局 MCP 列表、项目级禁用清单（`~/.claude.json` 中该项目的 `disabledMcpServers`）以及项目本地 `.mcp.json` 共同决定，界面展示全程脱敏不含密钥。
_Avoid_: MCP Config、Server List

**Session Activity（会话活跃度）**:
从本机 Claude Code 会话元数据中只读提取的项目近期交互记录（最近活跃时间、上次提示摘要、会话数量）及对应的只读项目 Memory 文件。
_Avoid_: Chat History、Logs

**Local MCP Bridge（本地 MCP 桥接）**:
独立运行的轻量 stdio MCP 服务进程，直接连接管理器同一份本地 SQLite 数据库，使 Claude Code 在对话中可直接查询项目上下文、记录待改项、更新状态与追加进度。
_Avoid_: Built-in Server、HTTP API

### 交付与质量闭环

**Delivery Readiness（交付就绪度）**:
对单个 Project 的代码交付准备状态观测，涵盖 GitHub 远程推送、三源版本一致性（Git Tag / 清单版本 / 交付产物文件名）、Code Review 增量以及可清理的已合并分支；默认仅对 `Active` 与 `Maintained` 阶段主动提示，且支持单项目豁免。
_Avoid_: Release Status、Deploy Check

**Release Artifact（交付产物）**:
位于 Project 交付目录（`release/`、`releases/`、`dist/`、`output/` 等）或根目录的最终安装包与工具文件（`.exe`/`.msi`/`.zip`/`.7z`/`.xlsm`），规范命名格式为 `<工具名>-v<X.Y.Z>[-后缀].<扩展名>`。
_Avoid_: Build File、Binary、打包文件

**Review Anchor（审查基准点）**:
管理器为某个 Project 记录的上一次完成 Code Review 的 Git 提交哈希（SHA），用于自动计算自上次审查以来累积的新增提交与待审状态。
_Avoid_: Last Commit、Review Checkpoint


