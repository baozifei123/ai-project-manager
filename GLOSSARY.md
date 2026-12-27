# AI 项目管理器领域术语表 (GLOSSARY)

面向本地多引擎 AI 编程工作流的桌面项目总控台，用于统一观测本地项目健康度、调度多引擎会话与配置、并基于本地遥测输出复盘与多口径排行。

## Language

### 项目发现与边界

**Project（项目）**:
被管理器纳入追踪的单个本地目录，既可以来自自动扫描发现，也可以由用户手动注册；支持自定义显示别名、分组赛道（`groupName`）与标签，路径失效时标记为 `Missing` 并保留历史数据。
_Avoid_: Repo、Folder、Workspace、仓库、目录

**Scan Root（扫描根目录）**:
用户配置的父级目录路径，管理器对其直接一级子目录执行自动发现以识别候选 Project。
_Avoid_: Watch Folder、Root Path、监控目录

**Ignored Directory（忽略目录）**:
位于 Scan Root 下、但被用户显式排除在 Project 列表之外的非项目或临时子目录。
_Avoid_: Hidden Folder、Blacklist、隐藏目录

### 工程基建与交付观测

**Engineering Health（工程健康度）**:
对单个 Project 的只读工程基建观测快照，覆盖 Git、AI Init 与 CodeGraph 三个维度及其健康指标。
_Avoid_: Status、Check Result、基建状态

**AI Init Status（AI 初始化状态）**:
表示 Project 是否具备 AI 协作上下文入口（`CLAUDE.md` 或 `AGENTS.md`）及其滞后状态，并与 `.claude/` 配置目录及项目级 `worktree.bgIsolation` 生效值（`.claude/settings.local.json` 优先于 `.claude/settings.json`）分别表达。
_Avoid_: Init Flag、Claude Config

**CodeGraph Status（CodeGraph 状态）**:
表示 Project 是否已建立 `.codegraph/` 索引，以及索引相对该项目最近一次 Git 提交的时效状态（已索引 / 索引滞后 / 未建索引）。
_Avoid_: Index Status、Graph State

**Git Status（Git 状态）**:
表示 Project 是否已初始化 Git，以及工作区洁净度（干净 / 有未提交改动）、当前分支、未提交变更数量与远程仓库关联状态。
_Avoid_: VCS State、Repo Status

**Delivery Readiness（交付就绪度）**:
对单个 Project 的代码交付准备状态观测，涵盖 GitHub 远程推送、三源版本一致性（Git Tag / 清单版本 / 交付产物文件名）、Code Review 增量以及可清理的已合并分支；默认仅对 `Active`（进行中）阶段主动提示，并支持单项目豁免。
_Avoid_: Release Status、Deploy Check

**Release Artifact（交付产物）**:
位于 Project 交付目录（`release/`、`releases/`、`dist/`、`output/` 等）或根目录的最终安装包与工具文件（`.exe`/`.msi`/`.zip`/`.7z`/`.xlsm`），规范命名格式为 `<工具名>-v<X.Y.Z>[-后缀].<扩展名>`。
_Avoid_: Build File、Binary、打包文件

**Review Anchor（审查基准点）**:
管理器为某个 Project 记录的上一次完成 Code Review 的 Git 提交哈希（SHA），用于自动计算自上次审查以来累积的新增提交与待审状态。
_Avoid_: Last Commit、Review Checkpoint

### 进度与需求追踪

**Lifecycle Stage（项目阶段）**:
Project 当前所处的宏观推进阶段，固定为四档：`Inbox`（待整理，兼容旧值 `idea`）、`Active`（进行中）、`Standby`（待命，合并原 `maintained` 与 `paused` 并兼容旧值）、`Archived`（已归档）。
_Avoid_: Project Status、Phase、进度状态

**Current Focus（当前焦点）**:
每个 Project 置顶的一句简短说明，记录当下正在推进的核心目标或明确下一步。
_Avoid_: Next Step、Pinned Note、摘要

**Progress Entry（进度日志）**:
附属于某个 Project 的按时间排列的推进记录，可手工录入或通过 `SessionToProgressModal` 从会话沉淀。
_Avoid_: Log、Note、Activity、备注

**Change Item（待改项）**:
附属于某个 Project 的单条独立需求、缺陷修复或体验优化事项，拥有类型（`Feature`/`Bug`/`Polish`/`Chore`）、优先级（`High`/`Medium`/`Low`）、标签与四态流转（`Open` / `In Progress` / `Done` / `Dropped`）。
_Avoid_: Todo、Issue、Ticket、Note、需求笔记

**Global Change Pool（全局待改池）**:
跨所有 Project 汇总未完成 Change Item 的统一视图。
_Avoid_: Global Todo、All Issues、任务总表

**Planning Artifact（规划文件）**:
Project 目录中已存在的外部 AI 规划文件（如 `task_plan.md`、`progress.md`、`openspec/`），由管理器只读识别与展示，不反向写入。
_Avoid_: Project Docs、External Plan

**Prompt Bundle（指令打包）**:
将选中的一个或多个 Change Item 与对应 Project 的 Current Focus、工程上下文组合而成的结构化文本，供一键复制或拉起指定 AI 引擎执行。
_Avoid_: Copy Text、AI Message、Prompt Template

### 多引擎治理与桌面交互

**AI Engine（AI 引擎）**:
本系统统一纳管的五类本地 AI 编码运行时：`claude`（Claude Code）、`agy`（Antigravity CLI）、`t3`（T3 Code）、`codex`（Codex CLI）与 `orca`（Orca 多 Agent 工作台；其托管会话同时记录底层实际驱动的 `subAgent`，如 `antigravity`、`claude`、`codex`）。
_Avoid_: Tool、Provider、Bot

**Unified Radar（多引擎脉冲）**:
会话中心首页的跨引擎统一状态流，聚合各纳管引擎的运行中、待回复/待决策、限流（含 `resetAt`）、失败与上下文水位红线会话，并支持一键定位或跨引擎接力。
_Avoid_: Session List、Dashboard

**Agent Stealth Vault（Claude 隐身保险箱）**:
位于 `~/.claude/jobs-stealth/` 的本地卡片索引隔离区，用于收纳非活跃的 Claude Agent View 卡片而不删除 `~/.claude/projects/*.jsonl` 真实对话历史；支持置顶、防隐身保护与一键恢复。
_Avoid_: Recycle Bin、Trash、Session Archive

**Three-Way Sync Baseline（三方同步基线）**:
保存在 `settings.project_t3_sync_baselines` 与 `project_t3_archive_snapshots` 中的状态锚点，用于在 AI 项目管理器、T3 Code 与 Claude 隐身保险箱之间先反向拉取再正向推送，防止阶段/置顶/归档同步时互相覆盖或回弹震荡。
_Avoid_: Sync Cache、State Copy

**Cross-Engine Relay（跨引擎接力）**:
从某一引擎的会话提取结构化上下文摘要，交给另一引擎在同一 Project 上无缝继续执行的工作流。
_Avoid_: Session Transfer、Migration

**Floating Ball（贴边悬浮球）**:
桌面端独立的置顶迷你窗口（`floating-ball`），实时显示各纳管引擎的运行、待决策、限流与异常提示，不打断主屏幕工作流。
_Avoid_: Widget、Overlay、Tray Popover

**Spotlight（全局呼出窗）**:
通过全局快捷键（默认 `Alt+Space`）唤起的轻量独立窗口（`spotlight`），用于秒级检索项目与跨引擎会话并触发快捷操作。
_Avoid_: Global Search、Launcher

**Project Skill / MCP Scope Profile（项目技能与 MCP 作用域）**:
项目级 `.claude/skills/` 专属技能与跨层级（项目本地 / 项目共享 / 全局）计算出的实际生效 MCP 视图；所有配置展示均对凭据字段脱敏，写入前严格校验并留存 `.ai-pm.bak`。
_Avoid_: Local Plugin、Raw Config

**Companion CLI（项目伴生 CLI）**:
绑定到某个 Project 的本地自研命令行工具及其安装命令、关联 Skill 与 `--version` 巡检状态，集中登记在「CLI 工具箱」与 `aipm cli` 台账中。
_Avoid_: Script、Tool Binary

### 遥测、复盘与无头控制面

**ULTE（Unified Local Telemetry Engine，统一本地遥测引擎）**:
实现于 `src-tauri/src/telemetry.rs`、复用 `data.db` 的增量本地事实库（`telemetry_*` 表），结合 `notify` 文件监听脏标记与单调递增 `telemetry_epoch`，统一沉淀 Git 提交、各纳管引擎会话与 `cc-switch` Token 汇总。
_Avoid_: Cache DB、Stats Crawler

**Multi-Lens Rankings（多口径排行榜）**:
实现于 `src-tauri/src/rankings.rs` 的纯本地、零 LLM Token 确定性评分引擎，输出因子透明的项目榜（7 维）、赛道榜（4 维）与会话榜（4 维），供「复盘统计」页与 `aipm stats rank` 共享。
_Avoid_: AI Score、Leaderboard

**Retro Report Mode（复盘报告模式）**:
「复盘统计」与 `aipm report` 支持的三种视角：`workload`（四维工作量复盘）、`briefing`（按赛道归类的对外汇报周报，支持排除指定分组）、`audit`（精力与效率审计）。
_Avoid_: Weekly Summary、Export Template

**Headless CLI（`aipm` 无头命令行）**:
与桌面端共享 `ai_project_manager_lib` 和同一 WAL SQLite 的独立命令行二进制（已全面替代退役的 `ai-pm-mcp`），面向 AI Agent 与本地脚本提供 `--json` 输出和 `--dry-run` 预演能力。
_Avoid_: Local MCP Bridge、MCP Server
