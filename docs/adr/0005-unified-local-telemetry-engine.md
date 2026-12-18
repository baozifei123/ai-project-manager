# 引入统一本地遥测引擎（ULTE）与确定性排行计算

> **状态：现役**

在 `src-tauri/src/telemetry.rs` 建立统一本地遥测引擎（Unified Local Telemetry Engine, ULTE），复用现有 `data.db` 存储增量事实表（`telemetry_git_heads`、`telemetry_git_commits`、`telemetry_claude_files`、`telemetry_claude_daily`、`telemetry_t3_threads`、`telemetry_codex_sessions`、`telemetry_agy_sessions`、`telemetry_cc_switch_hourly`、`telemetry_t3_agy_turns`），并通过 `notify` 文件监听驱动按源脏标记与单调递增 `telemetry_epoch`。

在此事实层之上，`src-tauri/src/rankings.rs` 提供 100% 本地、零额外 LLM Token、因子透明可解释的多口径确定性排行（项目 7 维、赛道 4 维、会话 4 维），由桌面端「复盘统计」与无头 CLI `aipm stats rank` 共享，彻底消除打开统计页或生成复盘时重复全盘扫描与数十个 Git 子进程并发风暴。

## Considered Options

- **每次查询实时扫盘 + 临时内存缓存**：随着纳管项目达到 50+、历史会话超过数千条，跨窗口切换与 CLI 调用每次冷启动耗时数秒且反复拉起大量 Git 子进程。
- **独立新建第二个 SQLite 数据库**：增加备份导出、路径覆盖（`AI_PM_DB_PATH`）与事务一致性的维护复杂度，而 WAL 模式下的单库多表方案已能通过独立只读连接支撑并发读取。
