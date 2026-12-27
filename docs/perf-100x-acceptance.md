# 百倍性能优化验收记录

2026-12-27，Windows 本机，基线 `8c1c382`，分支 `baozifei123/perf-100x-engine`。未发布或替换安装包，未对生产数据库执行迁移。

## 结论

T3 未变快照达到百倍目标。Showcase 的进程内计算低于 20 ms，独立 CLI 仍高于目标。真实语料全文索引缩小 2.18 倍，未达到 5–7 倍。首次迁移和缓存未命中的成本见下表。

## 同机实测

用同一份线上 SQLite 只读备份，各进程通过 `AI_PM_DB_PATH` 指向独立副本。CLI 从基线和 Phase 2 分别 Release 构建。每组连续启动 6 次，取后 5 次中位数，包括进程创建、打开数据库、访问外部源和输出。外部会话仍在追加。以下是单机样本。

| 路径 | 基线 | 优化后 | 说明 |
|---|---:|---:|---|
| T3 首次快照 | 85.55 ms | 100.31 ms | 同一 2.27 GB 库，13 个会话，单样本回退 |
| T3 热查询中位数 | 38.2406 ms | 0.0103 ms | 约 3,713 倍，低于 0.1 ms |
| T3 热查询 P95 | 44.8729 ms | 0.0173 ms | 同一 Release 探针，基线 30 次，新版 1,000 次 |
| `aipm stats showcase --days 30` | 1,056.38 ms | 64.37 ms | 16.4 倍，首次无持久缓存为 1,111.35 / 1,194.46 ms |
| Showcase 进程内第一次计算 | 1,004 ms | 16 ms | 91 个展示项，新进程复用磁盘缓存，83 条项目探测记录 |
| Showcase 同进程再计算 | 9 ms | 8 ms | 各 5 次中位数 |
| `aipm search Windows --engine claude` | 136.96 ms | 102.11 ms | 默认 20 条 |
| `aipm search 项目 --engine claude` | 136.97 ms | 100.54 ms | 两字深搜 |
| `aipm search --rebuild` | 676 ms | 3,867 ms | 前者刷新 v2，后者首次迁移和优化 v3，桌面由后台执行 |
| FTS 表及外置压缩正文 | 64.60 MiB | 29.69 MiB | SQLite dbstat，包含 FTS 辅助表，不含 meta/info |
| 数据库已用页 | 73.00 MiB | 38.16 MiB | 文件大小扣除 freelist |
| 数据库文件 | 73.05 MiB | 69.05 MiB | 空闲页可重复利用，未执行 VACUUM |

追加对照中，两个搜索命令及 Showcase 的标准输出逐字节一致。新版 Showcase 隔一段时间再启动一次为 302.92 ms。单独运行 `aipm --version` 11 次，后 10 次中位数为 32.57 / 31.97 ms，仅最小命令的端到端开销已超过 20 ms。

T3 基准循环调用 `get_t3_floating_ball_snapshot(None, "", &HashMap::new())`。命中需要版本、水位、基线与在线状态一致。在线探针复用 2 秒，时间相关状态最多复用 60 秒。数据变更后仍需重建投影，已合并原来两次 provider 扫描。该倍率仅适用于热缓存路径。

测试前生产库现场文件为 72,409,088 字节，WAL 为 56,917,832 字节。备份后的 WAL 与生产长运行 WAL 不可直接对比。单测 checkpoint 从 1,268,992 字节降至 0。8 MiB 是 WAL 重置时的保留限额，长事务期间仍可增长。未对用户库强制截断。

两份副本的 SQLite 3.46.0（项目绑定版本）`integrity_check` 均为 ok。基线落盘 1,149 条，新版 1,148 条，差异是静默不足 60 秒的一条 Codex 记录。热层随进程结束而释放，之后按源文件再读。

## 合成验证

- 250 MiB 文件追加两段共 59 字节，包含跨段中文 JSON，增量只读 59 字节，重读 0 字节。热搜、静默落盘、再次追加、短词、引擎筛选、长词假阳性和取消测试通过。
- 高重复中英文语料，净增页 1,044,480 → 20,480 字节。重复度高，不外推到真实会话。
- 99 次相同 Orca 更新（间隔模拟 6 秒）写入 0 行，第 600 秒更新心跳一次。测试覆盖连接自写、外部提交、T3 与隐身事件隔离、路径订阅去重、增量发现、雷达归属与版本变化。
- `detail=column` 不含位置。长词按三字符片段相交后核对连续原文，短词深搜核对最近候选。结果最多 60 条，但遇到假阳性或稀疏短词，解压的候选数可能超过 60。纯元数据模式不读取正文。保留原有会话文本头尾与单消息长度上限。

## 桌面验证

使用独立标识、库副本、空白页面和实际 Win32/WebView2 控件，静默启动。探针关闭快捷键、悬浮球、自动发现、自动休眠调度与自启修复，桌面应用层关闭编译优化。采样只包括主进程。生产基线的 71–72 线程和约 12% 单核（含 WebView2）来自运行 77 分钟的完整应用，不能与本表直接比较。

| 指标 | 基线 | 优化后 |
|---|---:|---:|
| 第 15 / 25 / 32 秒线程数 | 43 / 43 / 43 | 39 / 39 / 36 |
| 第 15–25 秒主进程 CPU 增量 | 437.5 ms | 复测 0 ms，前一轮 140.625 ms |
| 第 32 秒主进程工作集 | 65.94 MiB | 90.91 MiB |
| 退出后副本 WAL | 6,662,072 字节 | 0 字节 |
| 第 16 秒 Spotlight 是否存在 | 是 | 否 |

主进程工作集增加约 25 MiB，原因尚未分离。短窗口 CPU 采样有计时精度和启动时序影响，不能推断常驻零开销。未量化完整进程树的长期内存、功耗或单个渲染进程回收量。

- 首轮只隐藏主窗口时挂起失败。同步隐藏控制器后，TrySuspend 回调成功，第 35 秒 IsSuspended 为真，Resume 后为假。Spotlight 首次按需创建，隐藏 302 秒后已释放，可再次创建。修正挂起后又用缩短的等待复核重建。关闭请求会被应用拦截，因此超时后直接销毁窗口。
- Edge 159 无头模式，1340 × 860 视口，每类 1,200 项，预热 10 帧，每帧滚动 200 px，采样 120 帧。雷达、T3 和卡片使用实际 CSS 和合成 DOM，最后一项均可聚焦并滚入视口。约 60 fps 的上限使该样本只能说明帧率维持情况。
- 项目表格使用生产 React、实际 OverviewProjectRow、构建出的 CSS 和模拟项目。直接在单元格、标题块、行或 tbody 上应用延迟渲染都发生过掉帧。最终超过 100 行时每 20 行一张原生表格，复用相同列定义，在每张表格外层启用延迟渲染。三轮对照单表与最终组件，后者为 59.991–59.997 fps。表中记三轮中位数。
- 组件实测可触发右键菜单回调、行拖放（含跨批次第 20 行到第 21 行）、末行复选框空格键与 Tab 聚焦，修改列定义后末行宽度随之从 500 变为 650 px。未在完整生产界面操作列宽拖柄、验证排序落库、通知、音频、全局热键或恢复后的表单状态。分表后读屏与跨批次重新排序的焦点保持仍需实机回归。

| 场景 | 原 fps | 现 fps | 帧间隔 P95 原 / 现（ms） |
|---|---:|---:|---:|
| 雷达 | 60 | 59.50 | 16.8 / 16.8 |
| T3 线程 | 60 | 60 | 16.8 / 16.8 |
| 项目卡片 | 59.99 | 59.99 | 16.8 / 16.8 |
| 项目表格 | 59.99 | 60.00 | 16.8 / 16.8 |

## 验证与改动范围

各阶段编译、静态检查和测试最终均通过。量化目标部分达成。Phase 1 首轮 CLI 契约测试遇到 Windows 错误 193，发现测试产物为空。重新生成后串行复跑完整套件通过。Rust 使用 `src-tauri/Cargo.toml`，执行 `cargo check`、`cargo test` 和 `cargo clippy --all-targets -- -D warnings`。另在隔离 APPDATA 下运行原来忽略的三项手动测试。前端每阶段执行 `pnpm typecheck`、`pnpm test`。最后执行 `pnpm build`。

| 阶段 | 提交 | Rust 常规 + 手动 | 前端 | 主要变更 |
|---|---|---:|---:|---|
| 0 | `b1240e0` | 243 + 3 | 182 | 事件隔离、外部写探针、Orca 写入门控、WAL |
| 1 | `b8e3a6b` | 247 + 3 | 182 | 统一文件订阅、Win32 事件泵、T3 连接、雷达 |
| 2 | `20bbce2` | 251 + 3 | 182 | 追加读取、热层、压缩索引、Showcase 缓存 |
| 3 | 本报告所在提交 | 252 + 3 | 182 | WebView2、Spotlight、渲染与心跳 |

### 逐阶段文件清单

- Phase 0　`src-tauri/src/agent_stealth.rs`、`src-tauri/src/db.rs`、`src-tauri/src/lib.rs`、`src-tauri/src/orca/types.rs`、`src-tauri/src/showcase.rs`、`src-tauri/src/telemetry.rs`
- Phase 1　`src-tauri/Cargo.toml`、`src-tauri/src/agent_stealth.rs`、`src-tauri/src/codex.rs`、`src-tauri/src/commands.rs`、`src-tauri/src/desktop_events.rs`、`src-tauri/src/discovery.rs`、`src-tauri/src/fs_event_hub.rs`、`src-tauri/src/lib.rs`、`src-tauri/src/mcp_health/monitor.rs`、`src-tauri/src/radar_store.rs`、`src-tauri/src/t3code/floating_ball.rs`、`src-tauri/src/t3code/search_export.rs`、`src-tauri/src/t3code/window_watcher.rs`、`src-tauri/src/telemetry.rs`、`src/api.ts`、`src/App.tsx`、`src/components/FloatingBallPage.tsx`、`src/components/UnifiedRadarTab.tsx`、`src/types.ts`
- Phase 2　`src-tauri/Cargo.lock`、`src-tauri/Cargo.toml`、`src-tauri/src/ai_updates.rs`、`src-tauri/src/db.rs`、`src-tauri/src/session_search.rs`、`src-tauri/src/showcase.rs`、`src-tauri/src/telemetry.rs`
- Phase 3　`docs/perf-100x-acceptance.md`、`src-tauri/Cargo.lock`、`src-tauri/Cargo.toml`、`src-tauri/src/commands.rs`、`src-tauri/src/lib.rs`、`src-tauri/src/window_idle.rs`、`src/components/FloatingBallPage.tsx`、`src/components/overview/OverviewProjectCard.tsx`、`src/components/OverviewPage.tsx`、`src/components/SpotlightPage.tsx`、`src/components/t3code/T3ThreadsPane.tsx`、`src/components/UnifiedRadarTab.tsx`、`src/styles.css`

## 合并与回归注意事项

从 `8c1c382` 按提交顺序合并。未碰 `scanPolicy*`、`scanner.rs`、`Sidebar.tsx`、`AppModals.tsx` 或 App 的获焦扫描入口。合并时保留主干扫描策略，对照 `lib.rs`、`commands.rs`、`api.ts` 和 `types.ts` 的增量注册。未拆 Cargo 工作区，未变更版本。首次运行前保留备份，避免新旧版本并发维护同一 FTS 模式。未改 Orca 私有库或受管项目文件。
