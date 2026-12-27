# Orca 多 Agent 工作台适配架构与实施设计（Phase 1）

> **基线版本**：`v2.33.1`（`master` `f8b6d79`）  
> **关联决策**：[ADR-0006: Orca 集成以官方 CLI 为唯一权威协议并禁止直读写内部 SQLite](adr/0006-orca-cli-authoritative-protocol.md) · [领域术语表](../GLOSSARY.md)  
> **适用分支**：`baozifei123/feat-orca-integration`

---

## 1. 产品定位与分期边界

### 1.1 五引擎分层定位

AI 项目管理器统一纳管的五类本地 AI 运行时按职责分为两层：

| 层级 | 引擎 ID | 定位说明 |
| --- | --- | --- |
| **底层原子 Agent** | `claude` / `codex` / `agy` | 专注单会话执行，不托管多项目侧边栏、Git Worktree 编排或多 Agent 并发调度 |
| **外层多 Agent 工作台（Host）** | `t3` / `orca` | 托管多个底层 `subAgent`（`antigravity` / `claude` / `codex` 等），自带项目列表、Worktree 生命周期与官方控制面 |

`orca` 与 `t3` 在产品概念和交互入口上享有**完全同等的一等公民地位**；但在工程实现上，充分利用 Orca 官方 `orca --json` CLI 已经完备的能力，采用**薄协议接入**而非照搬 T3 的私有 SQLite 解析与自建清理轮子。

### 1.2 Phase 1（本轮）与 Phase 2（后续）范围划分

- **Phase 1（本轮交付：观测 + 轻调度 + ULTE 遥测 + `aipm` 只读）**
  - 权威 CLI 封装层（`local` 本机范围、自动探测与一次性自动启用、8~10 秒可见态节流轮询、离线回落 ULTE 快照）。
  - 五引擎统一脉冲（`UnifiedRadarTab`）与右侧分栏详情抽屉（`SessionSplit` + `OrcaSessionPreviewDrawer`：`agent read` 预览、Chat 原地 `agent send` 追问、一键唤起 Orca）。
  - 桌面闭环：贴边悬浮球（`FloatingBallPage`）、全局呼出窗（`SpotlightPage`）、记一条进展（`SessionToProgressModal`）、双向跨引擎接力（`CrossEngineRelayModal`）、本地可逆软归档（`orca_archived_sessions`）与收藏书签。
  - 跨引擎防重计归因（Worktree 归因主项目 + 防误扫 + 两级保守去重）、本地 FTS5 增量索引 + 按需 `orca search --json`、ULTE `telemetry_orca_sessions` 与复盘统计。
  - `aipm` 聚合命令接入（`doctor` / `stats` / `search` / `fav` / `archive`）及新增只读 `aipm orca status|list|read`。
- **Phase 2（明确留白，不在本轮实现）**
  - 项目阶段双向防震荡同步（薄调 `orca repo hide` / `orca repo unhide`）。
  - Orca Worktree 安全清理面板（薄调 `orca worktree rm` / `orca workspace cleanup preview|run`）。
  - 从 Orca 未纳管 Repo 自动发现并导入 AI 项目管理器。
  - 远程配对主机（`--environment`）与 WSL 中继主机（`relayed-wsl:`）的多主机纳管。

---

## 2. 权威协议与 Rust 模块设计（`src-tauri/src/orca/`）

### 2.1 目录与模块拆分

在 `src-tauri/src/orca/` 下按职责拆分为内聚子模块，并在 `src-tauri/src/lib.rs` 注册 `pub mod orca;`：

| 模块 | 职责 |
| --- | --- |
| `mod.rs` | 模块导出与公共常量（默认轮询节流、超时、合法枚举白名单） |
| `cli.rs` | 可执行文件探测、受控子进程执行（`CREATE_NO_WINDOW` + 超时 + JSON envelope 解析）、参数防注入校验与 `runtime_unavailable` 退避判定 |
| `types.rs` | 面向前后端 IPC 的 `#[serde(rename_all = "camelCase")]` 结构体与 `orca --json` 原始 DTO 反序列化 |
| `overview.rs` | 主快照采集（`orca worktree ps --json` + `orca repo list --json` 补全主仓路径）、项目归因、两级去重指纹提取、离线 ULTE 快照回落 |
| `actions.rs` | 交互写/读操作封装：`agent read`、`agent send`、`repo add` + `agent launch`、`worktree activate` / `terminal switch` + Win32 窗口置前、`search`、`agent installed` |
| `floating_ball.rs` | 面向悬浮球与脉冲红点的轻量聚合快照 `OrcaFloatingBallSnapshot`（含去重所需的工作区与指纹集合） |
| `tests.rs` | 纯 Rust 单元测试（协议反序列化、参数校验防注入、归因与去重、离线回落） |

### 2.2 CLI 定位与安全执行契约

1. **探测优先级（命中即止）**：
   1. 环境变量 `ORCA_CLI_COMMAND`（存在且可执行）
   2. 设置页覆写路径 `AppSettings.orca_cli_path`（非空时校验为文件且可执行）
   3. 系统 `PATH` 中的 `orca.exe` / `orca`
   4. Windows 默认安装路径 `%LOCALAPPDATA%\Programs\orca\resources\bin\orca.exe`
2. **执行约束**：
   - 严格遵循 Windows 后台子进程红线：`#[cfg(windows)] cmd.creation_flags(CREATE_NO_WINDOW)`。
   - 仅执行官方 `--json` 参数，单次只读命令默认超时 6 秒（`agent launch` / `agent send` 12 秒）；通过 `run_blocking` 卸载，不阻塞 Tauri 主线程。
   - **永不自动执行 `orca open`**：当 `status` 或 `worktree ps` 返回连接失败 / `runtime_unavailable` 时，记录离线状态并进入指数退避（例如 10s → 20s → 40s → 上限 60s），绝不在后台强行弹出或启动用户已关闭的 Orca 桌面端。
   - **防 CLI Flag 注入校验**：所有传入 `orca` 子命令的 `orcaSessionId`、`--agent`、`--model`、`--effort`、`--surface`、`--worktree` 选择器必须拒绝空串、控制字符以及以 `-` 开头的可疑参数；`orcaSessionId` 统一校验 UUID / `orca_session_id:<uuid>` 格式。

### 2.3 官方命令映射表

| 场景 | 官方 CLI 命令 | 备注 |
| --- | --- | --- |
| 运行态与安装探测 | `orca status --json` | 获取 `app.running`、`runtimeId`、`capabilities` |
| 主快照（Repo+Worktree+Agents） | `orca worktree ps --json` | 单次调用拿到全量 `local` worktrees 与嵌套 `agents[]` |
| 仓库主路径映射 | `orca repo list --json` | 建立 `repoId -> repo.path` 权威映射（内存短期缓存，减少重复拉取） |
| 已安装底层 Agent 列表 | `orca agent installed --json` | 供设置页下拉与默认 Agent 展示 |
| 读取对话记录 | `orca agent read orca_session_id:<id> --limit <n> --json` | 供 `SessionSplit` 预览、`SessionToProgress`、接力源提取与按需 FTS5 补全 |
| 向 Chat 追问 | `orca agent send orca_session_id:<id> <text> --json` | 仅限 `kind == "chat"`；Terminal Agent 拒绝并在 UI 引导跳转终端 |
| 新起任务 / 接力目标 | （按需 `orca repo add <path> --json` →）`orca agent launch --worktree <selector> --prompt <text> [--agent <id>] [--surface chat\|terminal] [--focus] --json` | 默认落主工作区；`--agent`/`--surface` 留空则跟随 Orca 默认；Spotlight 后台直发不传 `--focus` |
| 跳转唤起 Orca | Terminal：`orca terminal switch <handle> --json`；Chat：`orca worktree activate --worktree <selector> --json` + Win32 置前 Orca 窗口 | 若为 `folder` 工作区且 `worktree activate` 不支持，则优雅降级为仅置前 Orca 窗口并 Toast 提示 |
| 专项深搜 | `orca search --query <text> --limit <n> --json` | 先检查 `--index-status --json` 的 `enabled`，仅在用户主动筛选 Orca 深搜时触发 |

---

## 3. 数据模型、持久化、ULTE 与去重归因

### 3.1 `AppSettings` 兼容扩展与一次性自动启用

在 `src-tauri/src/models.rs`、`src-tauri/src/db.rs` 与 `src/types.ts` 中向后兼容新增以下字段（全部带 `#[serde(default)]`，兼容旧 `data.db` 与 `BackupPayload`）：

| Rust 字段（`AppSettings`） | TS 字段 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `orca_cli_path: String` | `orcaCliPath?: string` | `""` | 用户自定义 `orca.exe` 覆盖路径 |
| `orca_default_agent: String` | `orcaDefaultAgent?: string` | `""` | 留空跟随 Orca 默认（`antigravity`/`claude`/`codex` 等） |
| `orca_default_surface: String` | `orcaDefaultSurface?: "" \| "chat" \| "terminal"` | `""` | 留空跟随 Orca 自身的 Chat/CLI 偏好 |
| `floating_ball_show_orca: bool` | `floatingBallShowOrca?: boolean` | `true` | 悬浮球是否显示 Orca 会话 |

- **一次性自动启用**：仿照 `db.rs` 中的 `auto_enable_codex_once_if_detected`，新增 `Database::auto_enable_orca_once_if_detected(&self, orca_available: bool)`，通过 `settings` 表标记键 `orca_auto_enabled_done = '1'` 确保首次探测到本机安装 Orca 时自动将 `"orca"` 追加至 `enabled_ai_engines`；用户一旦手动取消勾选，永不重复自动打开。

### 3.2 本地可逆软归档表（`orca_archived_sessions`）

在 `Database::init_schema` 中幂等建表（与 `agy_archived_sessions` 同构），纳入 `src-tauri/src/archive.rs` 统一 `ArchiveRequest` 流水线：

```sql
CREATE TABLE IF NOT EXISTS orca_archived_sessions (
    session_id TEXT PRIMARY KEY,
    worktree_path TEXT,
    archived_at TEXT NOT NULL
);
```

- 展示层归档判定：`effective_archived = worktree.is_archived || local_orca_archived_ids.contains(orca_session_id)`。
- Phase 1 点击「归档 / 取消归档」仅读写 `orca_archived_sessions`，完全不向 Orca 发起任何破坏性写命令；若 Orca 侧本身 `worktree.isArchived == true`，UI 显示来源徽标提示“Orca 已归档”。

### 3.3 ULTE 事实表与全量锁序

在 `src-tauri/src/telemetry.rs` 中：

1. **锁序扩展**：新增 `static LOCK_ORCA: Mutex<()> = Mutex::new(());`，全量清理/重建锁序严格更新为：
   `LOCK_GIT -> LOCK_CLAUDE -> LOCK_T3 -> LOCK_CODEX -> LOCK_AGY -> LOCK_ORCA -> LOCK_CC_SWITCH`
   （需同步更新 `docs/AGENT_REFERENCE.md`）。
2. **新增持久化快照表 `telemetry_orca_sessions`**（幂等建表，供离线浏览、复盘统计、多口径排行与 `aipm stats` 复用）：

```sql
CREATE TABLE IF NOT EXISTS telemetry_orca_sessions (
    orca_session_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,                 -- 'chat' | 'terminal'
    sub_agent TEXT NOT NULL,            -- 'antigravity' | 'claude' | 'codex' | ...
    repo_id TEXT,
    repo_name TEXT,
    repo_path TEXT,                     -- 主仓库归因路径
    worktree_id TEXT,
    worktree_path TEXT,
    worktree_name TEXT,
    branch TEXT,
    is_main_worktree INTEGER NOT NULL DEFAULT 1,
    is_worktree_archived INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL,
    prompt TEXT NOT NULL DEFAULT '',
    last_assistant_message TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL,                -- 'working' | 'blocked' | 'waiting' | 'done'
    outcome TEXT,                       -- 'success' | 'error' | ...
    unread INTEGER NOT NULL DEFAULT 0,
    is_pinned INTEGER NOT NULL DEFAULT 0,
    updated_ts INTEGER NOT NULL DEFAULT 0,
    last_seen_ts INTEGER NOT NULL DEFAULT 0,
    cached_excerpt TEXT NOT NULL DEFAULT '' -- 按需 agent read 沉淀的摘要，供离线预览与 FTS5
);
CREATE INDEX IF NOT EXISTS idx_torca_updated_ts
    ON telemetry_orca_sessions(updated_ts DESC);
CREATE INDEX IF NOT EXISTS idx_torca_repo_path
    ON telemetry_orca_sessions(repo_path);
```

3. **Token 与排行统计口径**：
   - Orca 会话正常计入 `rankings.rs` 与复盘报告的**会话数、活跃天数、项目/赛道活跃度、复盘进展素材**。
   - 因官方 CLI 不提供单会话 Token 消耗，Orca 会话的 `metricTokens` 固定为 `0`（不伪造估算值），界面标注“由底层账单源（如 `cc-switch`）统计”；避免与底层账单双倍叠加。

### 3.4 Worktree 归因与防误扫

1. **自动发现防误扫（`src-tauri/src/discovery.rs`）**：
   - 将 `%USERPROFILE%\orca\workspaces`（及 Orca 返回的非主 `worktree.path`）加入噪声/Worktree 排除集合，同时沿用现有 `.git` 文件型 linked worktree 检测，确保 Orca 派生的 Worktree 绝不会被误建为独立项目。
2. **项目归因（`src-tauri/src/token_usage_range.rs` `ProjectCwdMatcher`）**：
   - 优先级：① 通过 `worktree.repoId -> repo.path` 精确命中 `models::path_key`；② 现有 `.git` linked worktree 溯源回主仓库；③ 路径最长前缀匹配；④ 历史已删 Orca Worktree 路径兜底（识别 `\orca\workspaces\<repo_folder>\...` 归回唯一匹配的托管项目）。

### 3.5 无私有 DB 约束下的两级保守去重（落地 Q2 + Q3）

实测 `orca worktree ps` / `orca agent show` 不暴露底层 Claude/Codex 原生 UUID，且 Orca 的 AGY/Codex 运行在隔离目录（原生扫描器不可见），重叠面主要集中在 **Orca Worktree 或主工作区内运行的 Claude Code / 终端 CLI**。去重严格分两级执行（在脉冲合并与悬浮球聚合中共享纯函数）：

1. **L1 · 派生 Worktree 强归属**：
   - 收集所有非主 Orca Worktree 规范路径集合 `orcaLinkedWorktreeKeys`（`isMainWorktree == false`）。
   - 任意 Claude / Codex / AGY 原始会话的 `normalizeWinPathKey(cwd)` 落在 `orcaLinkedWorktreeKeys` 内（相等或子目录）→ 认定由 Orca 托管，标记 `hostedByOrca = true`，在多引擎脉冲与悬浮球中抑制底层重复卡片、统一归口给 `orca` 引擎展示（底层引擎维护页仍可查看原始文件）。
2. **L2 · 主工作区保守弱指纹**：
   - 仅当某条 Orca 会话位于主工作区（`isMainWorktree == true`）且底层引擎类型与 `orca.subAgent` 一致（如 `claude`↔`claude`、`codex`↔`codex`、`agy`↔`antigravity`）时触发：
   - 要求同时满足：① `normalizeWinPathKey(cwd)` 精确相等；② `|orca.updatedTs - native.updatedTs| <= 120` 秒；③ 标题或首条 Prompt 规范化后存在明确前缀/包含命中（任一为空则不触发 L2）。
   - **保守原则**：宁可偶发漏去重并存，绝不误吞用户在同目录独立终端里手动启动的原生会话。

### 3.6 跨引擎全文搜索（`src-tauri/src/session_search.rs`）

- **日常全局搜索（毫秒离线、零重复）**：
  - `session_search_meta` 与 FTS5 表新增 `engine = 'orca'` 增量索引源，直接从 `telemetry_orca_sessions` 索引 `title + prompt + last_assistant_message + cached_excerpt`；当用户预览某条 Orca 会话触发 `orca agent read` 时，顺带回填 `cached_excerpt` 并触发增量 FTS 更新。
- **Orca 专项深搜（按需在线透传）**：
  - 当用户在搜索界面显式限定 `engine = "orca"` 并勾选“深搜 Orca 历史索引”时，先调 `orca search --index-status --json` 确认 `enabled == true`，再调 `orca search --query <q> --json`，按 `orcaSessionId` / 路径过滤合并展示并标注来自 Orca 在线索引。

---

## 4. IPC 契约与四处同步清单

严格遵守 IPC 契约红线：同步更新 `src-tauri/src/commands.rs`（重活走 `run_blocking`）、`src-tauri/src/lib.rs`（`generate_handler!`）、`src/api.ts`、`src/types.ts`。

| Tauri Command | 参数（camelCase） | 返回结构 | 说明 |
| --- | --- | --- | --- |
| `get_orca_status` | `cliPathOverride?: string` | `OrcaCliStatus` | CLI 解析路径、版本、是否在线、`runtimeId`、错误码 |
| `get_orca_overview` | `forceRefresh?: boolean` | `OrcaOverview` | 在线拉 `worktree ps` + `repo list` 并写 ULTE；离线返回 ULTE 快照 + `online: false` + `staleSinceTs` |
| `get_orca_floating_ball_snapshot` | 无 | `OrcaFloatingBallSnapshot` | 悬浮球专用精简快照（在线走缓存/节流，含 `linkedWorktreePaths` 供去重） |
| `list_orca_installed_agents` | 无 | `OrcaInstalledAgent[]` | 封装 `orca agent installed --json`，供设置页与发任务下拉 |
| `read_orca_agent_messages` | `sessionId: string, limit?: number` | `OrcaAgentTranscript` | 封装 `orca agent read`，同时异步更新 `telemetry_orca_sessions.cached_excerpt` |
| `send_orca_agent_message` | `sessionId: string, text: string, now?: boolean` | `OrcaSendResult` | 仅限 Chat 会话，封装 `orca agent send` |
| `launch_orca_agent` | `req: OrcaLaunchRequest` | `OrcaLaunchResult` | 校验并按需 `repo add`，执行 `orca agent launch` |
| `focus_orca_session` | `req: OrcaFocusRequest` | `OrcaFocusResult` | Terminal 走 `terminal switch`，Chat 走 `worktree activate` + Win32 置前 Orca |
| `search_orca_sessions` | `query: string, path?: string, limit?: number` | `OrcaSearchResult` | 专项深搜，先查 `--index-status` 再调 `orca search --json` |

同时扩展已有契约：
- `archive_sessions` / `ArchiveSessionKey`：支持 `engine: "orca"`（读写 `orca_archived_sessions`）。
- `extract_session_summary`：支持 `engine: "orca"`（通过 `orca agent read` 生成进展/接力摘要）。

---

## 5. 前端交互与五引擎闭环设计

### 5.1 引擎元信息与轮询节流

- `src/types.ts`：`export type AiEngine = "claude" | "agy" | "t3" | "codex" | "orca";`
- `src/lib/aiEngine.ts`：
  - `ALL_AI_ENGINES` 加入 `"orca"`；视觉标识点采用 `bg-cyan-500`（与 Claude 紫 / T3 天蓝 / Codex 琥珀 / AGY 翠绿及告警红明显区分），标签 `"Orca"` / 短标 `"ORC"`。
  - `launchEngineInit` / `launchEngineContinue` / `launchEngineWithPrompt` 完整接入 `engine === "orca"`，底层统一走 `api.launchOrcaAgent(...)`（自动补 `repo add`、默认主工作区、遵循设置页 `orcaDefaultAgent` / `orcaDefaultSurface`）。
- **轮询节流**：
  - 在 `UnifiedRadarTab` 与 `FloatingBallPage` 中，仅当 `orca` 在 `enabledAiEngines` 中且窗口可见时，按 **8~10 秒** 节流拉取 `getOrcaOverview` / `getOrcaFloatingBallSnapshot`；窗口失焦/隐藏降频至 30~60 秒或暂停；Rust 层维护单飞（in-flight dedup）与短 TTL 缓存（如 4s），防止主窗口与悬浮球并发重复拉起 `orca.exe`。

### 5.2 状态映射规范（Radar & 悬浮球）

Orca 官方状态为 `working` / `blocked` / `waiting` / `done`（其中 `blocked` 与 `waiting` 均表示需要人工介入），统一映射到 `RadarSessionStatus`：

| Orca 状态组合 | `RadarSessionStatus` | 悬浮球分类 / 提示 |
| --- | --- | --- |
| `state === "blocked" \|\| state === "waiting"` | `blocked` | 待决策 / 待介入（最高优先级提醒） |
| `state === "working"` | `running` | 运行中 |
| `state === "done" && (unread \|\| outcome === "error")` | `live` | 待处理 / 刚完成或异常（支持一键记进展 / 跳转） |
| `state === "done"`（已读且正常） | `idle` | 空闲历史 |
| `isArchived`（Orca 原生或本地软归档） | `archived` | 已归档 |

### 5.3 会话中心（`UnifiedRadarTab` + `SessionSplit`）

不另建重型独立 Orca Tab，完全融入 `v2.33.1` 刚刚收敛好的 `UnifiedRadarTab + SessionSplit` 架构：

- **列表卡片**：显示 `Orca` 引擎圆点 + `subAgent` 副徽标（如 `Orca · AGY` / `Orca · Claude`）+ Worktree/分支信息；离线模式顶部展示轻量横幅“Orca 当前离线，展示最近本地快照（更新时间）”。
- **右侧详情抽屉（新增 `src/components/orca/OrcaSessionPreviewDrawer.tsx`）**：
  - 仿照 `T3ThreadPreviewDrawer.tsx` 接入 `UnifiedRadarTab.renderDetail`，接收 `headerNav`：
  - 展示会话元信息（项目、Worktree 路径、分支、`subAgent`、类型 Chat/Terminal、状态）。
  - 异步调用 `readOrcaAgentMessages` 渲染最近对话流（离线时降级展示 `lastAssistantMessage` / `cachedExcerpt`）。
  - **原地追问**：当 `kind === "chat"` 且 Orca 在线时，底部提供轻量追问输入框调用 `sendOrcaAgentMessage`；Terminal 会话明确提示“终端会话请跳转 Orca 操作”。
  - **快捷操作栏**：一键唤起 Orca、记一条进展（`SessionToProgressModal`）、跨引擎接力（`CrossEngineRelayModal`）、收藏书签、本地软归档/恢复。

### 5.4 高频桌面入口闭环

- **贴边悬浮球（`FloatingBallPage.tsx`）**：在 `Promise.all` 中并行接入 `getOrcaFloatingBallSnapshot()`，按 3.5 节两级规则过滤底层重复卡片，汇总 `liveCount` / `workingCount` / `blocked`，点击条目支持直接唤起 Orca 或跳主窗口 `SessionSplit` 定位该会话。
- **全局呼出窗（`SpotlightPage.tsx`）**：
  - 支持选择 `Orca` 引擎直发 Prompt（后台模式不传 `--focus`，不打断当前窗口）。
  - `?关键词` 跨引擎全文搜索原生覆盖 `engine = "orca"` 命中项，回车直接唤起 Orca 或打开会话预览。
- **项目工作台与抽屉（`OverviewPage` / `ProjectMissionBlade` / `ProjectDetailPage`）**：自动透出归因后的 Orca 活跃脉冲数与一键以 Orca 发起任务。
- **设置页（`SettingsPage.tsx`）**：引擎配置区新增 Orca 卡片——展示 CLI 探测结果与在线状态、自定义 CLI 路径覆写、默认 `subAgent` 下拉（来自 `listOrcaInstalledAgents`）、默认 `surface`（跟随 Orca / Chat / Terminal）、悬浮球开关。

---

## 6. `aipm` 无头 CLI 扩展（Phase 1）

在 `src-tauri/src/bin/aipm/` 中新增 `cmd_orca.rs` 并扩展聚合命令：

1. **聚合命令接入**：
   - `aipm doctor [--json]`：增加 Orca CLI 探测路径、在线状态与 `capabilities` 体检项。
   - `aipm stats` / `aipm report`：读取 `telemetry_orca_sessions` 纳入五引擎活跃度与复盘输出。
   - `aipm search <query> [--engine orca] [--json]`：支持检索本地 FTS5 中的 `orca` 会话。
   - `aipm fav` / `aipm archive`：兼容 `engine = "orca"` 键。
2. **新增只读子命令 `aipm orca`**（与 `aipm t3` 风格保持一致）：
   - `aipm orca status [--json]`：输出 CLI 路径、运行状态、已登记 Repo/Worktree/Agent 概览计数。
   - `aipm orca list [--project <name|id>] [--state working|blocked|waiting|done] [--offline] [--json]`：列出在线或 ULTE 缓存的 Orca 会话（含归因项目、`subAgent` 与 Worktree 路径）。
   - `aipm orca read <session-id> [--limit <n>] [--json]`：读取指定 Orca 会话的最近消息。

---

## 7. 分批实施路线与验证计划

| 里程碑 | 核心交付 | 验证门禁 |
| --- | --- | --- |
| **M1 · Rust 协议与数据底座** | `src-tauri/src/orca/*`、`models.rs`/`db.rs` 设置与自动启用、`orca_archived_sessions`、`telemetry_orca_sessions` + 锁序、`discovery.rs` 排除 + `ProjectCwdMatcher` 归因 | `cargo check` + `cargo test`（覆盖 mock JSON 解析、防 flag 注入、离线 ULTE 回落、Worktree 归因与锁序） |
| **M2 · IPC、搜索与去重聚合** | `commands.rs`/`lib.rs`/`api.ts`/`types.ts` 四处同步、`session_search.rs` Orca FTS5 索引、`floating_ball.rs`、两级去重核心逻辑 | `cargo test` + `pnpm typecheck` + 去重边界单测（L1 派生 Worktree + L2 保守时间窗） |
| **M3 · 前端五引擎 UI 闭环** | `aiEngine.ts`、`unifiedRadar.ts`、`OrcaSessionPreviewDrawer.tsx`、`UnifiedRadarTab`、`FloatingBallPage`、`SpotlightPage`、记进展/接力弹窗、`SettingsPage` | `pnpm typecheck && pnpm test`（状态映射、雷达合并、筛选归档 Vitest 用例） |
| **M4 · `aipm` 控制面与收尾** | `cmd_orca.rs`、聚合命令适配、`docs/AGENT_REFERENCE.md` 锁序/引擎源更新、`clippy` 清零 | `cargo clippy --all-targets -- -D warnings` + `cargo test` + `pnpm typecheck && pnpm test` + 本机 `aipm orca status/list` 实测 |

---

## 8. Phase 2 融合架构：AI-PM × Orca 职责分工与演进蓝图（`v2.35+`）

### 8.1 职责分工宪法（宏观总控 vs 微观执行）

| 层级 | 归属 | 职责边界 |
| --- | --- | --- |
| **宏观资产与复盘总控台** | AI 项目管理器（AI-PM） | 跨项目台账与阶段（`Active`/`Standby`/`Archived`/`Inbox`）、全局待改池、Current Focus、进度日志、工程健康（Git/AI Init/CodeGraph）、交付就绪度、复盘与多口径排行、Skills/MCP 资产治理、伴生 CLI 台账、主力工作台模式（`primaryWorkbench: orca \| t3 \| dual`） |
| **微观并发执行工作台** | Orca（Host） | 多 Agent 并发编码、Git Worktree 隔离、原生 `repo hide/unhide`、原生 26-Agent 会话全文检索（`orca search`）、原生自动清理规则（`workspace cleanup`）、原生多账号配额读数（`account list` `rateLimits`） |

**核心原则**：
- 严格维持 [ADR-0006](adr/0006-orca-cli-authoritative-protocol.md) 禁止直读写 Orca 内部 SQLite 的红线；所有读写均经由官方 `orca --json` CLI 薄透传。
- **不重复造 Orca 已做好的重轮子**：Worktree 清理复用 `orca workspace cleanup` / `orca worktree rm`；实时配额复用 `orca account list` `rateLimits`；在线对话深搜优先借力 `orca search`。
- **写回保守边界**：AI-PM 仅在显式操作或阶段变更单点触发 `repo hide/unhide`（不做后台定时强推）；标已读（`worktree set --read`）随时安全；`--comment` / `--workspace-status` 仅写入派生任务 Worktree，不覆写主工作区看板列。

### 8.2 分批交付清单

- **Phase 2 · P0（`v2.35.0` 落地）**：
  1. **未读红点同步**：新增 `mark_orca_worktree_read`（薄调 `orca worktree set --worktree <selector> --read --json`），在会话抽屉点击「标已读」、记进展或本地软归档未读 Orca 会话时同步消除 Orca 侧边栏蓝点。
  2. **Orca 原生 Worktree 清理薄封装**：封装 `get_orca_cleanup_rules`、`set_orca_cleanup_rule`、`preview_orca_workspace_cleanup`、`run_orca_workspace_cleanup` 与 `remove_orca_worktree`（默认禁用 `--force`），同步至设置页薄面板与 `aipm orca cleanup`。
  3. **实时配额透传桥**：封装 `get_orca_rate_limits`（60s 短缓存，薄调 `orca account list --json` 提取 Antigravity 分桶 + Codex Team 5h/周配额），接入会话脉冲雷达与 `aipm orca quotas`。
- **Phase 2 · P1（下一批次）**：
  1. **跨引擎检索融合**：Orca 在线时自动聚合 `orca search` 对话正文与 AI-PM 待改项/进展日志/收藏备注，离线回落本地 ULTE/FTS5。
  2. **待改池 ↔ Orca 任务闭环桥**：派发待改项到派生 Worktree 时自动写 `worktree set --comment` + `--workspace-status in-progress`；记进展收口时自动勾完待改项 + 置 `completed` & `--read`。
