# 子系统参考手册（按需查阅）

本文件收纳从根 `AGENTS.md` 下沉的子系统实现细节，仅在改动对应模块时读取。

## 五引擎配置与状态源

- **Claude**：`~/.claude.json`（信任与全局 MCP）、项目 `.claude/settings[.local].json` & `.mcp.json`；隐身保险箱 `~/.claude/jobs-stealth/manifest.json`（`STEALTH_OP_LOCK` 串行，仅迁卡片索引，不删真实对话 JSONL）。
- **AGY**：`~/.gemini/antigravity-cli/settings.json`（`trustedWorkspaces` 前缀信任）、全局 MCP `~/.gemini/config/mcp_config.json`、只读 `conversation_summaries.db`。
- **Codex**：`~/.codex/config.toml`（`CODEX_HOME` 可覆盖，`toml_edit` 无损写）；会话优先只读 `state_*.sqlite`，回退 JSONL。
- **T3 Code**：只读 `~/.t3/userdata/statev2.sqlite` 投影；写入走官方 `t3` CLI + Bearer Token + WebSocket RPC（请求串行化，批量支持取消）；worktree 根 `~/.t3/worktrees`（`T3CODE_HOME` 可覆盖）。
- **Orca**：严格遵循 [ADR-0006](adr/0006-orca-cli-authoritative-protocol.md)——在线全走官方 `orca --json` CLI（`worktree ps`、`repo list/add`、`agent read/send/launch/installed`、`worktree activate`、`terminal switch`、`search`），严禁直读写 `%APPDATA%\orca\` 内部 SQLite；离线只读 ULTE `telemetry_orca_sessions` 快照，永不自动 `orca open`；worktree 根 `~/orca/workspaces` 已纳入 `discovery.rs` 排除与 `ProjectCwdMatcher` 归因。

## 三方状态同步与 Worktree 清理

- **防震荡**：`t3code::sync_projects_to_sessions` 全量同步先执行 T3→AI-PM 反向拉取再推送，依赖 `settings.project_t3_sync_baselines` 与 `project_t3_archive_snapshots` 防覆盖与恢复；默认跳过运行中会话；收敛后立即写回 baseline 并触发事件防文件监听回弹。
- **Worktree 安全边界**：仅清理 `~/.t3/worktrees` 内或 `.git` 为文件的真实 linked worktree；有活跃线程、未提交或未推送改动时标记 `locked_by_safety`（除非显式 `force_dirty`）；默认移入回收站。改动后需确认 `--dry-run` 分支与不删运行中会话。

## ULTE 本地遥测、锁序与前端缓存

- **ULTE 锁序**：`src-tauri/src/telemetry.rs` 在 `data.db` 维护增量 `telemetry_*` 表，由 `notify` 监听驱动脏标记与单调 `telemetry_epoch`。全量清理或重建必须严格遵循锁序 `GIT -> CLAUDE -> T3 -> CODEX -> AGY -> ORCA -> CC_SWITCH` 防死锁与重复累计。
- **前端缓存失效**：写操作后按需调用 `invalidate_all_ai_config_caches`、`invalidate_stealth_cache`、`invalidateT3OverviewCache` 或 `clearAllPageCaches`；纯逻辑与单测放在 `src/lib/`。

## 打包 manifest 与数据路径覆盖

- **Windows MSVC manifest**：`build.rs` 按二进制分别嵌入 manifest（`release` 下主程序 `ai-project-manager` 为 `requireAdministrator`，`aipm` 始终 `asInvoker`，`debug`/测试默认 `asInvoker`，均嵌入 Common-Controls v6 防崩溃；主程序支持 `AI_PM_AS_INVOKER=1` / `AI_PM_REQUIRE_ADMIN=1` 覆写）。
- **路径覆盖**：默认 DB `%APPDATA%\com.local.ai-project-manager\data.db`。`AI_PM_DB_PATH`（以及 `--db <path>`）**仅作用于 `aipm` 无头 CLI**；桌面端 `lib.rs` 始终使用 Tauri `app_data_dir` 下的 `data.db`，不会读取 `AI_PM_DB_PATH`。NSIS 安装钩子清理旧版 `ai-pm-mcp.exe` 并将 `aipm.exe` 装入 `%USERPROFILE%\.local\bin` + 用户 PATH。
- **CLI 可写范围与 19 模块清单**：`aipm` 共 19 个顶层模块（`project` / `todo` / `log` / `stats` / `search` / `ai` / `doctor` / `cli` / `archive` / `fav` / `backup` / `report` / `digest` / `batch` / `sync` / `restore` / `stealth` / `t3` / `orca`）。注意 `project scan`（不带 `--dry-run` 会写库）、`archive`（含 `orca` 引擎）、`orca sync`、`orca cleanup run` 均为可写命令，自动调用前须先 `--dry-run` 预演。
