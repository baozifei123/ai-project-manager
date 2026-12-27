# Orca 集成以官方 CLI 为唯一权威协议并禁止直读写内部 SQLite

> **状态：已采纳（Accepted）**

与 T3 Code 混合采用只读 `~/.t3/userdata/statev2.sqlite` + `t3` CLI 写通道不同，AI 项目管理器接入 Orca 时确立以官方 `orca --json` CLI 为**唯一写通道与唯一在线权威读通道**（以单次 `orca worktree ps --json` 为主快照，辅以 `status`、`repo`、`worktree`、`agent`、`terminal`、`search` 等命令与 `capabilities` 协商）。

无论在线还是离线，**一律禁止直接读取或写入 `%APPDATA%\orca\` 下的任何内部 SQLite（如 `agent-session-domain.db`、`orchestration.db`）或私有状态文件**。当 Orca 桌面端/守护进程离线，或需支撑高频本地遥测、复盘统计与离线全文检索时，统一读取本系统 `data.db` 内的 ULTE 历史快照表（`telemetry_orca_sessions`）与本地 FTS5 索引，并向用户显式标识离线缓存状态。

## Considered Options

- **直接读写 `%APPDATA%\orca\agent-session-domain.db` 与 `orchestration.db`**：读取延迟极低且离线可直接扫盘，但 Orca 桌面端迭代极快、内部表结构（如 `journal_*`、`agent_session_*`）未对外承诺稳定，直读会导致高频发版后的 schema 漂移维护负担，直写更会破坏 Orca 的租约、fence 与事件投影一致性。
- **在线走 `orca` CLI、离线只读内部 SQLite 降级**：保留了双套数据读取实现，依然要长期跟踪 Orca 私有数据库 schema 变更，且离线与在线字段口径易分裂。
- **纯依赖在线 `orca` CLI、完全不做本地缓存**：协议最干净，但用户在 Orca 未启动时打开 AI 项目管理器查看多引擎脉冲、复盘统计或运行 `aipm stats` / `aipm search` 会丢失全部 Orca 历史数据。

## Consequences

- `src-tauri/src/orca/` 封装独立的 `orca` CLI 定位与调用层（依次探测 `ORCA_CLI_COMMAND` → 设置页覆写路径 → `PATH` → `%LOCALAPPDATA%\Programs\orca\resources\bin\orca.exe`；Windows 统一 `CREATE_NO_WINDOW`、超时与 `runtime_unavailable` 指数退避，且**永不自动调用 `orca open` 强行拉起已关闭的 Orca**）。
- ULTE 事实库新增 `telemetry_orca_sessions` 持久化已采集的 Orca 会话快照（全量锁序追加 `ORCA` 于 `AGY` 之后、`CC_SWITCH` 之前），并在无私有 DB 字段的约束下采用“派生 Worktree 路径强归属 + 主工作区保守弱指纹”两级规则防止与底层 Claude/Codex/AGY 重复计数。
- Phase 1 聚焦观测、轻调度、ULTE 复盘与 `aipm` 只读控制面（单会话归档采用 `orca_archived_sessions` 本地可逆软归档，不写 Orca 状态）；Phase 2 引入项目阶段同步与 Worktree 清理时，也必须全部经由 `orca repo hide/unhide`、`orca worktree rm` / `orca workspace cleanup` 等官方 CLI 执行。
- 详细架构与实施设计见 [`docs/orca-integration-design.md`](../orca-integration-design.md)。
