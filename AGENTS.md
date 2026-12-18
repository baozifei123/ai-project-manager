# AGENTS.md

> **演进优先原则**：本文件是本仓库面向 Claude Code / Codex CLI / Antigravity / T3 Code 的单一事实源（`CLAUDE.md` 仅保留 `@AGENTS.md` 薄指针）。文中记录默认护栏与防踩坑要点，**不是冻结开发的禁令**——用户明确要求架构演进、新增能力或重构时直接推进，平时按「错题本模式」仅在踩坑或红线变更时更新；仅【硬红线】不可擅自突破。定位代码优先用 `codegraph_explore`（`.codegraph/` 已索引），领域术语查 `GLOSSARY.md`，架构决策见 `docs/adr/`。

## 1. 项目定位与技术栈

**AI 项目管理器 (AI Project Manager)**（版本以 `package.json` / `Cargo.toml` 为准）是 Windows 优先、纯本地、零云端上传的桌面总控台：Tauri v2 + Rust + 内嵌 SQLite（`src-tauri/`）；React 19 + TypeScript(strict) + Tailwind CSS v4 + Vite + Vitest（`src/`）。管理本地项目巡检、待改池与进展日志、四引擎（Claude Code / Antigravity `agy` / T3 Code / Codex CLI）会话与配置治理、Claude 隐身保险箱、贴边悬浮条与全局 Spotlight、ULTE 本地遥测与多口径复盘排行，以及无头命令行 `aipm`。

## 2. 常用命令（包管理器：`pnpm`，无 ESLint/Prettier）

- **前端**：`pnpm dev`（`localhost:1420` 严格端口）、`pnpm typecheck`（`tsc --noEmit`）、`pnpm build`、`pnpm test`（单文件 `pnpm vitest run <file>`，按名 `-t "<pattern>"`）。
- **桌面与 Rust**：`pnpm tauri dev`、`cargo check --manifest-path src-tauri/Cargo.toml`、`cargo test --manifest-path src-tauri/Cargo.toml`（定向 `--lib <name>` / `--bin aipm` / `--test <name>`）、`cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`。
- **完整安装包**：`pnpm build:installer`（依次 `tauri build --no-bundle` → 以 `AI_PM_AS_INVOKER=1` 构建 `aipm` → NSIS 打包；`build.rs` 在首次构建缺失 `aipm.exe` 时建占位文件；NSIS 钩子清理旧版 `ai-pm-mcp.exe` 并将 `aipm.exe` 装入 `%USERPROFILE%\.local\bin` + 用户 PATH）。
- **无头 CLI（`aipm`）**：`src-tauri/src/bin/aipm/` 多模块实现，覆盖 `project|todo|log|stats|search|ai|doctor|cli|backup|report|sync|restore|stealth|t3`（全面替代已下线的旧版 `ai-pm-mcp`），支持 `--json`、`--dry-run`、全局 `--db` / `--t3-home`。其中 `stats` 支持 `tokens|rank|telemetry`，`report` 支持 `--mode workload|briefing|audit`，`doctor` 支持 `--clean-legacy-mcp` 与 `--rebuild-telemetry`。DB 默认 `%APPDATA%\com.local.ai-project-manager\data.db`（`AI_PM_DB_PATH` 可覆盖），T3 目录默认 `~/.t3`（`T3CODE_HOME` 可覆盖）。

## 3. 核心架构边界与四引擎路径速查

- **双二进制共享库**：`ai-project-manager`（桌面主窗 + `floating-ball` 悬浮球 + `spotlight` 全局呼出窗）与 `aipm` 共享 `ai_project_manager_lib` 与同一 SQLite（WAL）。
- **本地遥测与排行引擎**：ULTE（`src-tauri/src/telemetry.rs`）在同一 `data.db` 内维护增量 `telemetry_*` 事实表，由 `notify` 文件监听驱动脏标记与单调 `telemetry_epoch`（全量清理/重建必须遵循固定锁序 `GIT -> CLAUDE -> T3 -> CODEX -> AGY -> CC_SWITCH` 防死锁与重复累计）；`rankings.rs` 在此之上提供零 LLM Token、确定性的项目/赛道/会话多口径排行，供桌面 `ReportPage` 与 `aipm stats rank` 共享。
- **IPC 契约四处同步**：新增/修改 Tauri 命令必须同步 `src-tauri/src/commands.rs`（重活走 `run_blocking`）、`lib.rs` `generate_handler!`、`src/api.ts`、`src/types.ts`（DTO 统一 `#[serde(rename_all = "camelCase")]` + `serde` 默认值向后兼容）。
- **前端与缓存**：`App.tsx` 两阶段启动（`listProjectsFast` → 后台 `scanAllProjects`），无 URL 路由；纯逻辑与 Vitest 落在 `src/lib/`。写操作后按需失效 SWR 缓存（`invalidate_all_ai_config_caches` / `invalidate_stealth_cache` / `invalidateT3OverviewCache` / `clearAllPageCaches`）。
- **四引擎配置与状态源**：
  - **Claude**：`~/.claude.json`（信任与全局 MCP）、项目 `.claude/settings[.local].json` & `.mcp.json`；隐身保险箱 `~/.claude/jobs-stealth/manifest.json`（`STEALTH_OP_LOCK` 串行）。
  - **AGY**：`~/.gemini/antigravity-cli/settings.json`（`trustedWorkspaces` 前缀信任）、全局 MCP `~/.gemini/config/mcp_config.json`、只读 `conversation_summaries.db`。
  - **Codex**：`~/.codex/config.toml`（`CODEX_HOME` 可覆盖，`toml_edit` 无损写）；会话优先只读 `state_*.sqlite`，回退 JSONL。
  - **T3 Code**：只读 `~/.t3/userdata/statev2.sqlite` 投影；写入走官方 `t3` CLI + Bearer Token + WebSocket RPC（请求串行化，批量支持取消）；worktree 根 `~/.t3/worktrees`。

## 4. 【硬红线】与反直觉陷阱

- **集中存储不删盘**：被管理仓库默认只读探测，扫描绝不自动删除缺失项目；`aipm project remove` 只移出管理器并加忽略名单；Claude 隐身只迁卡片索引，绝不删除真实对话 JSONL。
- **DB 并发与迁移**：WAL + `foreign_keys = ON` + `busy_timeout = 5000`；文件 DB 另开只读 WAL 并发读连接，`open_in_memory()` 供测试。新增列只在 `Database::init_schema` 用幂等 `ALTER TABLE`，保持旧 `data.db` 与 `BackupPayload` 兼容。
- **三方状态同步防震荡**：`t3code::sync_projects_to_sessions` 全量同步须先 T3→AI-PM 反向拉取再推送，靠 `settings.project_t3_sync_baselines` 与 `project_t3_archive_snapshots` 防覆盖与精确恢复；默认跳过运行中会话；收敛后立即写回 baseline 并触发事件防文件监听回弹。
- **Worktree 与配置写入安全**：仅清理 `~/.t3/worktrees` 内或 `.git` 为文件的真实 linked worktree，有活跃线程/未提交/未推送则 `locked_by_safety`（除非显式 `force_dirty`），默认移入回收站。JSON 写前严格校验，走 `write_json_atomically_with_backup`（留 `.ai-pm.bak`）；Codex TOML 必须用 `toml_edit` 保注释；MCP/Hooks 展示必须脱敏；`codex exec` 绝不传 `--ask-for-approval`；session ID/model 校验防 CLI flag 注入。
- **显式 Git 收尾护栏**：`SessionToProgressModal` 遇脏工作区只提示，commit/stash 必须用户显式操作，保存绝不静默提交或 stash。
- **Windows 子进程与路径键**：所有后台子进程必须 `#[cfg(windows)] .creation_flags(CREATE_NO_WINDOW)`；`t3.cmd` 走解析后的 exe + `bin.mjs` 直启防中文路径乱码。跨引擎路径比较 Rust 用 `models::path_key`、前端用 `normalizeWinPathKey`。
- **打包权限与版本号**：`release` 打包时仅 `aipm` 用 `AI_PM_AS_INVOKER=1`，主程序保持 `requireAdministrator`（`debug`/测试默认 `asInvoker` 并嵌入 Common-Controls v6 manifest 以防 Windows 测试崩溃）；版本同步 `package.json`、`src-tauri/Cargo.toml`（及 `Cargo.lock`）、`src-tauri/tauri.conf.json`。本仓库 `.claude/settings.json` 设 `"worktree": { "bgIsolation": "none" }`。

## 5. 改动后验证清单

1. 前端：`pnpm typecheck && pnpm test`（纯函数同步补 `src/lib/*.test.ts`）。
2. Rust：`cargo check --manifest-path src-tauri/Cargo.toml && cargo test --manifest-path src-tauri/Cargo.toml`；大改动补 `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`。
3. 改 IPC 契约核对四处一致；改配置写/三方同步/Worktree 清理须确认 `.ai-pm.bak`、原子写、不删运行中会话及 `--dry-run` 分支。
