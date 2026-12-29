<p align="center">
  <img src="public/brand-icon.svg" width="84" height="84" alt="AI 项目管理器 Logo" />
</p>

<h1 align="center">AI 项目管理器</h1>

<p align="center">
  面向本地多引擎 AI 编程工作流的桌面项目总控台 · Tauri v2 + React 19 + Rust + SQLite + aipm CLI
</p>

---

## 简介

当你同时用 **Claude Code、Antigravity (`agy`)、T3 Code、Codex CLI、Orca** 推进几十个本地项目时，常见痛点是：**项目散落各目录、跨引擎会话状态失联、T3/Orca 线程与 Worktree 堆积、Agent View 卡片爆满、缺乏按项目与赛道维度的 Token 与产出复盘**。

**AI 项目管理器**是一个**纯本地、零云端上传**的 Windows 桌面总控台（配套共享核心库的无头命令行 `aipm`），把多项目观测、五引擎会话治理、贴边悬浮条监控、全局 Spotlight 检索、AI 资产配置、ULTE 本地遥测与多口径复盘排行收拢到一个轻量原生客户端中。

## 核心能力

### 1. 工作台与项目巡检
- **工作树归属与缓存过滤**。扫描根目录和发现 T3 项目时，会将经 Git 双向登记确认的工作树归到主仓库，可在主项目的路径菜单中查看。仅含 `node_modules`、`.vite`、`.vite-temp`、`__pycache__` 或 `.pytest_cache` 子目录的文件夹默认跳过。空目录保持原有发现行为，手动添加仍可用。
- **历史残留检查**。在「设置 → 项目与扫描 → 历史残留与 Git 工作树」点击「检测残留」，或运行 `aipm project residues --json` 只读查看。旧工作树条目只可移出管理器。可清理的缓存目录需要单独确认，操作会将整个目录及其内容移入 Windows 回收站。仅移出管理器会保留磁盘文件并忽略该路径，重新纳管时可手动添加。扫描不会自动移除已有或缺失的项目。
- **多视图项目总览**：表格视图（表头冻结、自适应列宽、手动拖拽排序）、卡片视图、4 维度拖拽看板（阶段 / 优先级 / 自定义分组 / 类型），以及右侧停靠的 `ProjectMissionBlade` 快速检视面板。
- **工程与交付健康度**：只读观测 Git 状态、AI Init（`CLAUDE.md` / `AGENTS.md`）滞后感知、CodeGraph 索引时效、三源版本一致性与交付产物就绪度。
- **3 秒恢复与快捷动作**：按多引擎 + Git 统一活跃时间排序，支持一键续聊/直达线程、跨引擎上下文接力（Cross-Engine Relay）、会话沉淀进展日志（显式 Git 收尾，不静默提交）与快速打开编辑器/终端/目录。

### 2. 五引擎会话中心与深度治理
- **五引擎脉冲（Unified Radar）**：跨 Claude Code / T3 Code / Antigravity / Codex / Orca 汇聚运行中、待决策、限流（含 `resetAt` 提示）、失败与上下文红线会话，支持一键跳转或唤醒。
- **T3 Code 工作台**：只读投影 `~/.t3/userdata/statev2.sqlite`，通过官方 `t3` CLI + WebSocket RPC 执行项目归档、线程结算、Worktree 安全清理（默认移入回收站）与三方基线防震荡同步。
- **Orca 工作台控制面**：严格遵循 [ADR-0006](docs/adr/0006-orca-cli-authoritative-protocol.md)，在线通过官方 `orca --json` CLI 执行状态巡检、项目幂等登记/可见性同步（`aipm orca sync`）与原生清理（`aipm orca cleanup`），离线回落 ULTE `telemetry_orca_sessions` 快照。
- **Claude 隐身保险箱**：仅迁移 Agent View 卡片索引至 `~/.claude/jobs-stealth/`，绝不删除 `~/.claude/projects/*.jsonl` 真实对话历史；支持置顶保护、按规则智能隐身与一键恢复。
- **Antigravity 与 Codex 会话面板**：支持五引擎全文会话检索、会话摘要提取与一键续聊。

### 3. 贴边悬浮球与全局 Spotlight
- **贴边悬浮球（`floating-ball`）**：独立置顶迷你窗，持续盯控多引擎运行中/待回复/限流/异常会话，点击直达对应线程或终端窗口。
- **全局 Spotlight（`spotlight`）**：通过可配置全局快捷键（默认 `Alt+Space`）随时呼出，快速搜索项目、跨引擎会话并执行动作。

### 4. ULTE 本地遥测、复盘报告与多口径排行榜
- **统一本地遥测引擎（ULTE）**：在同一 `data.db` 内增量索引 Git 提交、Claude JSONL、T3 线程、Codex/AGY 会话、Orca 离线快照与 `cc-switch` 小时汇总，由 `notify` 文件监听驱动脏标记，避免重复全盘扫盘与 Git 子进程风暴。
- **三模式复盘报告**：支持 `workload`（四维工作量复盘）、`briefing`（按业务赛道归类的对外汇报周报，支持排除指定分组）、`audit`（精力与效率审计），支持 `今天 / 近 2/3/7/14/30 天 / 全部 / 自定义区间` 与 Markdown 分栏预览导出。
- **确定性多口径排行榜**：100% 本地、零额外 LLM Token、因子透明可解释，覆盖项目榜（7 维：`value / potential / archived / roi / burn / health / risk`）、赛道榜（4 维）与会话榜（4 维），并与 Token 热力图、洞察分析、AGY 配额监控联动。

### 5. AI 资产治理、待改池与伴生 CLI 工具箱
- **全局 AI 资产与更新雷达**：集中查看多引擎 MCP（凭据脱敏）、Skills / Plugins / Hooks 与资产更新状态；项目详情支持 3 层配置优先级视图与安全写入（写前校验 + `.ai-pm.bak` 备份；Codex TOML 使用 `toml_edit` 无损保留注释）。
- **全局待改池（Change Pool）**：跨项目维护 `Feature / Bug / Polish / Chore` 待改项，支持一键打包 Prompt Bundle 交由任意引擎执行。
- **伴生 CLI 工具箱**：纳管项目自研 CLI 的绑定关系、安装命令与 `--version` 巡检。

在「全局 MCP 矩阵」或项目的 Codex 配置页点击「开始检查」，可核对 Codex 全局服务、插件缓存中的 MCP、T3 环境注册项和 CC Switch 的 Codex 开关。体检只读本地配置，提示同名启用、开关不一致及绝对路径失效，不会启动服务或验证远程登录。多个插件缓存版本无法确认时会提示跳过。

```powershell
aipm doctor --mcp-health --json
aipm doctor --probe-mcp --json
aipm doctor --repair-codex-paths --dry-run --json
aipm doctor --clean-legacy-mcp --dry-run --json
```

桌面端启动后会在后台巡检，监听全局配置、插件和 T3 配置文件变动。每 30 秒核对一次 Windows 注册的 Codex 安装位置和 CC Switch 的启用标记，每 30 分钟复查一次完整配置。异常或修复结果在主窗口显示，同一轮运行中持续存在的相同问题只提醒一次。管理器退出后巡检停止。

只有已失效的 Windows 商店版 Codex `node_repl`、`cua_repl` 和通知程序相关路径会自动修复，且要求唯一注册的安装包中存在对应目标。每个被修改的文件都会在旁边保留一份 `.ai-pm.bak`。后台不切换服务、不更新密钥、不清除注册。日常开关继续由 CC Switch 管理。手动修复和旧版清理可以先用 `--dry-run` 预览，确认后去掉该参数执行。旧版清理覆盖 Claude、AGY、Codex 和 T3 环境。T3 需在线且程序名与旧版匹配，写入通过官方 RPC 完成。

「测试全部启用项」和 `doctor --probe-mcp` 仅在手动触发时启动已启用的 stdio 程序或访问 Streamable HTTP 服务，最多同时测试 4 项，单项限时 12 秒。请先确认信任配置的程序。握手成功表示服务响应初始化，不保证具体工具或账号权限可用。测试不会调用业务工具，也不会自动登录或调用凭据辅助程序。使用 OAuth 或托管凭据的服务可能需要在原客户端复核。Windows 管理员桌面进程会将测试交给普通用户权限的 `aipm.exe`，若系统不支持，请在普通终端运行同一测试命令。

### 6. 无头命令行（`aipm`）
- 与桌面端共享 `ai_project_manager_lib` 与同一 WAL SQLite 数据库，NSIS 安装包会自动将 `aipm.exe` 部署至 `%USERPROFILE%\.local\bin` 并加入用户 `PATH`。
- 覆盖 19 个模块：`project`、`todo`、`log`、`stats`（`tokens / rank / telemetry / showcase`）、`search`、`ai`、`doctor`、`cli`、`archive`、`fav`、`backup`、`report`、`digest`、`batch`、`sync`、`restore`、`stealth`、`t3`、`orca`，统一提供 `--json` 结构化输出。
- **写入与预演**。`project scan`、`project remove`、`archive`、`batch run`、`backup import`、`backup restore-snapshot`、`sync`、`orca sync`、`orca cleanup run`、`t3 worktrees clean` 支持 `--dry-run`。直接执行 `project scan` 会写入纳管数据库。`project add` 和 `backup export` 不支持预演，即使加上 `--dry-run` 也会分别写入数据库和目标文件。其他命令请先查看对应模块的 `--help`。

## 隐私与安全边界

- **100% 本地存储**：所有元数据与 ULTE 遥测索引均存于本机 `%APPDATA%\com.local.ai-project-manager\data.db`，不上传任何代码或会话。
- **凭据脱敏与安全写入**：MCP / Hooks 展示自动脱敏；JSON 配置写前严格校验并自动原子写回留 `.ai-pm.bak`；Codex `config.toml` 无损保留注释。
- **无损目录与会话保护**：移除项目仅移出管理器并写入忽略名单，绝不删磁盘仓库；Claude 隐身不删真实对话；Worktree 清理默认拦截脏工作区与活跃线程并移入回收站。

## 本地开发与构建

### 环境要求
- Node.js 20+ 与 `pnpm`
- Rust 工具链（`rustup` / `cargo`）
- Windows 10/11（WebView2 + NSIS，用于构建 Windows 安装程序）

### 常用命令

```powershell
# 安装前端依赖
pnpm install

# 启动 Tauri 桌面开发模式（前端固定 localhost:1420）
pnpm tauri dev

# 前端类型检查、构建与单元测试
pnpm typecheck
pnpm build
pnpm test

# Rust 编译检查、单元测试与静态检查
cargo check --manifest-path src-tauri/Cargo.toml
cargo test --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings

# 构建完整 Windows NSIS 安装程序（含 asInvoker 权限的 aipm.exe）
pnpm build:installer
```

## 文档与架构索引

- Agent 协作规则与硬红线：[AGENTS.md](AGENTS.md)
- 领域术语表：[GLOSSARY.md](GLOSSARY.md)
- 架构决策记录（ADR）：
  - [0001 — 本地集中式存储](docs/adr/0001-centralized-local-storage.md)
  - [0002 — Tauri 桌面架构](docs/adr/0002-tauri-desktop-architecture.md)
  - [0003 — 独立 stdio MCP 桥接（已替代）](docs/adr/0003-standalone-stdio-mcp-bridge.md)
  - [0004 — 无头 CLI（aipm）替代 MCP](docs/adr/0004-headless-aipm-cli-over-mcp.md)
  - [0005 — 统一本地遥测引擎（ULTE）与确定性排行](docs/adr/0005-unified-local-telemetry-engine.md)
  - [0006 — Orca 官方 CLI 权威协议与离线快照边界](docs/adr/0006-orca-cli-authoritative-protocol.md)

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
