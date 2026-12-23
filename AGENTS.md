# AGENTS.md

> 演进优先，仅【硬红线】不可擅自突破。定位源码优先 `codegraph_explore`（`.codegraph/` 已索引）。

## 项目定位

Windows 优先、纯本地的 AI 编程项目总控台：Tauri v2 + Rust + SQLite（`src-tauri/`，双二进制 `ai-project-manager` 与无头 CLI `aipm` 共享 `ai_project_manager_lib`）；React 19 + TypeScript(strict) + Tailwind v4 + Vite + Vitest（`src/`）。

## 最小验证命令（`pnpm`，无 ESLint/Prettier）

- 前端：`pnpm typecheck && pnpm test`（单文件 `pnpm vitest run <file>`）
- Rust：`cargo check --manifest-path src-tauri/Cargo.toml && cargo test --manifest-path src-tauri/Cargo.toml`（大改动补 `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`）
- 打包：`pnpm build:installer`（单次构建主程序与 `aipm` 并出 NSIS）

## 【硬红线】与反直觉陷阱

- **只读不删盘**：被管理仓库默认只读探测，绝不自动删缺失项目或真实对话 JSONL；`SessionToProgressModal` 遇脏工作区只提示，绝不静默 commit/stash。
- **IPC 契约四处同步**：增改 Tauri 命令必须同步 `src-tauri/src/commands.rs`（重活走 `run_blocking`）、`lib.rs` `generate_handler!`、`src/api.ts`、`src/types.ts`（`#[serde(rename_all = "camelCase")]` + 向后兼容默认值）。
- **SQLite 并发与兼容**：保持 WAL + `foreign_keys = ON` + `busy_timeout = 5000`；新增列只在 `Database::init_schema` 用幂等 `ALTER TABLE`，兼容旧 `data.db` 与 `BackupPayload`。
- **外部配置安全写**：JSON 走 `write_json_atomically_with_backup`（留 `.ai-pm.bak`），Codex TOML 用 `toml_edit` 保注释；MCP/Hooks 展示脱敏；`codex exec` 不传 `--ask-for-approval`；校验 session ID/model 防 CLI flag 注入。
- **Windows 子进程与路径**：后台子进程必须 `#[cfg(windows)] .creation_flags(CREATE_NO_WINDOW)`；`t3.cmd` 解析 exe + `bin.mjs` 直启防中文乱码；跨引擎路径比较 Rust 用 `models::path_key`、前端用 `normalizeWinPathKey`。
- **发版同步**：版本号同步 `package.json`、`src-tauri/Cargo.toml`（含 `Cargo.lock`）、`src-tauri/tauri.conf.json`。`.claude/settings.json` 保持 `"worktree": { "bgIsolation": "none" }`。

## 按需参考

- 改四引擎配置路径、T3 同步防震荡、Worktree 清理、ULTE 锁序/缓存失效或打包 manifest 时：先读 [`docs/AGENT_REFERENCE.md`](docs/AGENT_REFERENCE.md)
- 领域术语查 [`GLOSSARY.md`](GLOSSARY.md)；架构决策见 [`docs/adr/`](docs/adr/)
