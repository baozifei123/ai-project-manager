# AI 项目管理器补丁立项规格（MCP 三引擎治理 · 源头去脏 · Orca 阶段联动）

> **状态**：已通过 `/grilling` 两轮对齐（Q1–Q13 全部锁定），可直接交付研发执行。  
> **基准提交**：`master` @ `47de278`（注意：`master` 工作区当前有 7 个未暂存的 FloatingBall 文件，研发必须在独立 Git worktree 中实施，严禁触碰或覆盖它们）。

---

## 0. 全局硬红线（执行必守）

1. **只读不删盘 / 不碰生产数据**：绝不自动删除缺失项目、真实对话 JSONL 或用户生产 `data.db` / 现网 Orca 侧边栏状态；所有单测与 CLI 验测必须使用临时目录与独立 `--db`。
2. **IPC 契约四处同步**：任何新增/修改 Tauri 命令，必须同步 `src-tauri/src/commands.rs`（重活走 `run_blocking`）、`src-tauri/src/lib.rs`（`generate_handler!`）、`src/api.ts`、`src/types.ts`（`#[serde(rename_all = "camelCase")]` + `#[serde(default)]` 向后兼容）。
3. **外部配置安全写**：JSON 走 `write_json_atomically_with_backup`（留 `.ai-pm.bak`）；Codex TOML 用 `toml_edit` 保留注释并备份；密钥/Token 展示脱敏，且**禁止将含凭据的原始 MCP 配置写入 `data.db` 或 `BackupPayload`**。
4. **Windows 子进程与路径**：后台子进程 `#[cfg(windows)] .creation_flags(CREATE_NO_WINDOW)`；跨引擎路径比较 Rust 用 `models::path_key`、前端用 `normalizeWinPathKey`。
5. **SQLite 兼容**：保持 WAL + `foreign_keys = ON` + `busy_timeout = 5000`；新增设置或表必须幂等兼容旧 `data.db` 与 `BackupPayload`。

---

## 1. 模块一：Codex 真项目级 MCP（Q1 · Q4 · Q9）

### 1.1 现状问题
- `src-tauri/src/codex.rs`（`toggle_codex_mcp_server` / `remove_codex_mcp_server` / `sync_selected_claude_mcps_to_codex`）目前仅读写全局 `~/.codex/config.toml`。
- 未接入 CC-Switch 休眠库（`ai_registry::get_cc_switch_mcps_cached`）。
- Claude → Codex 同步未拦截旧版 `type: "sse"`，且同名直接覆盖。

### 1.2 目标行为
1. **双层配置读写（项目级 + 全局级）**：
   - 支持读写 `<项目>/.codex/config.toml`（项目专属）与 `~/.codex/config.toml`（全局），全部使用 `toml_edit` 保留原注释并备份 `.ai-pm.bak`。
   - `ProjectCodexProfile` 拆清/补齐项目级 MCP 列表、全局 MCP 列表、项目级 `config.toml` 路径、`.git/info/exclude` 状态以及 `dormant_cc_switch_mcps`（从 `ai_registry::get_cc_switch_mcps_cached(home)` 读取，支持一键启用到项目级或全局级）。
2. **项目级覆写全局启停**：
   - 在项目视图停用某个全局 Codex MCP 时，在 `<项目>/.codex/config.toml` 写入 `[mcp_servers.<name>] enabled = false` 实现项目级停用，**不改动 `~/.codex/config.toml`**。
   - 在项目视图重新启用该全局 MCP 时，若项目级表项仅用于覆写 `enabled = false`，清理该覆写项使其恢复继承全局；若项目级有独立配置则移除 `enabled = false`。
   - 停用/移除项目专属 MCP 直接操作 `<项目>/.codex/config.toml`。
3. **非覆盖合并 + SSE 拦截**：
   - `sync_selected_claude_mcps_to_codex` 及 CC-Switch → Codex 启用接口新增 `target_scope: "project" | "global"`（默认 `"project"`）与 `overwrite_existing: bool`（默认 `false`）。
   - 默认跳过目标文件已存在的同名 MCP，仅在 `overwrite_existing == true` 时覆盖。
   - 拦截 `type` 为 `"sse"`（不区分大小写）的条目，在报告中统计 `sse_skipped` 与原因，不写入失效配置。
4. **自动信任保障（Q9）**：
   - 凡写入 `<项目>/.codex/config.toml`，自动静默调用 `ensure_codex_directory_trusted_quietly(project_path)`，确保 `~/.codex/config.toml` 中该目录已为 `trust_level = "trusted"`（未信任时补写，已信任不覆写），防止 Codex CLI 静默忽略项目配置。
5. **自动写 `.git/info/exclude`（Q4）**：
   - 凡在 Git 仓库内写入 `<项目>/.codex/config.toml`，默认一律将 `.codex/config.toml` 写入 `.git/info/exclude`（托管区块管理，与 AGY 一致），防止本机配置意外入库；UI 提供手动“移出排除以提交共享”开关。
6. **前端同步**：
   - 更新 `src/components/ai-config/CodexConfigWorkspace.tsx`，展示项目专属 / 全局双层 MCP、CC-Switch 休眠库一键启用、目标范围（默认项目级）与是否覆盖切换、`.git/info/exclude` 状态徽标与切换按钮。

---

## 2. 模块二：修 AGY 4 坑（Q2 · Q3 · Q4 · Q10）

### 2.1 坑 1：物理移除代替无效 `disabled: true` + 独立本地停用快照
- **现状**：`antigravity.rs::toggle_agy_mcp_server_at` 写 `"disabled": true`，AGY 实际忽略该字段仍继续加载。
- **目标**：
  1. **停用（`enabled = false`）**：从目标 `mcp_config.json` 的 `mcpServers` 中**物理移除**该条目，并将原 JSON 配置对象写入独立本地快照文件 `~/.gemini/config/.ai-pm-disabled-mcps.json`（按 `"global"` 与 `path_key(project_path)` 分桶，原子写 + `.ai-pm.bak`）。**严禁将原始配置/凭据写入 `data.db` 或 `BackupPayload`**。
  2. **启用（`enabled = true`）**：优先从 `~/.gemini/config/.ai-pm-disabled-mcps.json` 对应分桶取回配置（若无则回退 CC-Switch 库）写回 `mcp_config.json`，成功后清理该快照条目。
  3. **删除（`remove_agy_mcp_server_at`）**：同时从 `mcp_config.json` 与停用快照中彻底删除。
  4. **存量无效 `disabled: true` 自愈**：读取 `mcp_config.json` 时检测历史残留 `"disabled": true` 条目（暴露 `legacyDisabledCount` / 标记字段），UI/CLI 标红提示“AGY 不识别 `disabled: true`，实际仍在生效”，提供一键清理迁移命令/按钮，并在任意 toggle/写操作时自动把同文件内残留的 `disabled: true` 条目迁入快照并从 `mcp_config.json` 移除。

### 2.2 坑 2：插件目录按项目唯一 slug + 短 hash 隔离防串台
- **现状**：`AGY_PROJECT_MCP_PLUGIN_NAME = "project-mcps"` 固定写死，跨项目共享同一插件名导致 `~/.gemini/config/config.json` `plugins` 覆盖和缓存串台。
- **目标**：
  1. 提供确定性命名函数 `agy_project_mcp_plugin_name(project_path: &str) -> String`，格式为 `ai-pm-<ascii-slug>-<4hex>`（由目录名转安全 ASCII slug + `path_key(project_path)` 确定性 4 位十六进制短 hash 组成，避免中文路径与重名目录冲突）。
  2. 插件目录为 `<项目>/.agents/plugins/ai-pm-<slug>-<4hex>/`，内含 `plugin.json`（`"name"` 与目录名一致）与 `mcp_config.json`。
  3. **旧目录自动无损迁移**：
     - 只读扫描时若新目录不存在而旧目录 `.agents/plugins/project-mcps/` 存在，继续兼容读取并标记需要迁移（不丢展示）；
     - 任意写入操作（upsert / sync / CC-Switch 启用 / preset 套用 / 显式迁移）检测到旧 `.agents/plugins/project-mcps/` 时，自动无损合并迁移到新隔离目录、重写 `plugin.json` `"name"`、移除旧目录、并同步更新 `.git/info/exclude` 规则（把旧 `project-mcps/` 替换为新路径）。

### 2.3 坑 3：Claude → AGY 等项目级写入默认一律写 `.git/info/exclude`
- **现状**：`sync_selected_claude_mcps_to_agy_at` 漏调 `add_agy_git_exclude_rule`；`enable_cc_switch_mcps_for_agy_at` 仅含凭据时才写。
- **目标**：凡写入项目级 `.agents/plugins/<isolated>/`（包括 `sync_selected_claude_mcps_to_agy_at`、`upsert_agy_mcp_server_at`、`enable_cc_switch_mcps_for_agy_at`、迁移、三引擎套餐套用），只要目标是 Git 仓库，**默认一律**写入 `.agents/plugins/<isolated>/` 到 `.git/info/exclude`（保留 UI 手动解除排除选项）。

### 2.4 坑 4：修复 `AgyMcpPane.tsx` 路径拼错 Bug
- 修复 `src/components/ai-config/AgyMcpPane.tsx` 第 935 行 `${profile.projectMcpPluginPath}\\.mcp.json` → `${profile.projectMcpPluginPath}\\mcp_config.json`。
- 同步修复同文件第 972 行删除确认弹窗文案中的 `.mcp.json` → `mcp_config.json`，并全仓检索 AGY 相关文件确认无其他 `.mcp.json` 误写（同时用动态 `profile.projectMcpPluginPath` / 插件名展示，不再硬编码 `project-mcps`）。

---

## 3. 模块三：三引擎统一 MCP 套餐 + `aipm ai apply-preset` 无头命令（Q5 · Q11）

### 3.1 数据模型（向后兼容）
- 扩展 `AiPresetPayload`（`src-tauri/src/models.rs` & `src/types.ts`），**保留全部既有 Claude 字段并保持 `#[serde(default)]`**：
  - 新增三引擎分组 MCP 字段（例如 `engine_mcps: Option<EngineMcpPresetGroup>` 或分字段 `claude_mcps` / `agy_mcps` / `codex_mcps`，清晰表达各引擎期望启用的 MCP **名称列表**，以及 Claude 既有的 `disabled_global_mcps` / `enabled_local_mcps` 兼容语义）。
  - **零明文密钥落库**：套餐中**仅保存 MCP 名称引用**，不把 `env`/`headers` 明文配置写入 `data.db`。
  - 旧版仅含 Claude 字段的自定义预设继续 100% 有效：当 `agy` / `codex` 分组为空/未配置时，套用只操作 Claude。
- **3 套内置预设升级**（`ai_discovery.rs::build_builtin_presets`）：
  - `builtin:dev-minimal`、`builtin:audit-finance`、`builtin:reset-global` 同步补齐三引擎 MCP 分组语义；其中 `builtin:reset-global` 在三引擎下清空各自的项目级覆写/项目专属 MCP（AGY 移入停用快照，Codex 清项目级条目，Claude 清项目禁用与 local 覆写），不动全局配置。

### 3.2 MCP 定义解析优先级与执行模式
1. **实时解析优先级**（套用时按名称查完整定义，翻译成目标引擎格式）：
   `当前项目已有定义 > CC-Switch 库 > Claude (.mcp.json / ~/.claude.json) > AGY 全局 > Codex 全局`
   - 若某名称在所有源均未找到：跳过并在 diff / report 中记为 `missing_source` 告警，不中断其余 MCP。
   - 若目标引擎为 AGY 或 Codex 且源配置为 `type: "sse"`：跳过并在 diff / report 中记为 `unsupported_sse`，不报错中断。
2. **执行模式（仅操作项目级，不动三引擎全局配置）**：
   - `merge`（**CLI 默认**）：增量把套餐中列出的 MCP 写入目标引擎项目级配置（非覆盖合并），不动项目已有的其他 MCP。
   - `align`：把目标引擎项目级 MCP 严格对齐为套餐清单——套餐外的项目级 MCP：
     - AGY：移入 `~/.gemini/config/.ai-pm-disabled-mcps.json` 并从项目 `mcp_config.json` 移除；
     - Codex：移除项目专属多余条目，对不想在项目生效的全局条目写 `enabled = false`；
     - Claude：按原有 `align` 规则更新项目级配置。
     - **红线：绝不删除三引擎全局配置里的 MCP 定义。**
3. **前端 UI 同步**：
   - 更新 `src/components/ai-config/PresetManagerModal.tsx`（及批量套用弹窗）：支持查看/编辑三引擎分组 MCP、提供“一键复制到另两引擎”快捷按钮、Diff 预览按引擎分组展示（含 `missing_source` / `unsupported_sse` 提示）。

### 3.3 `aipm` 无头 CLI 写能力（`src-tauri/src/bin/aipm/cmd_ai.rs` + `help.rs`）
- 新增 `aipm ai presets [--json]`：列出全部内置 + 用户自定义套餐（含 ID、名称、覆盖引擎、各引擎 MCP 数量）。
- 新增 `aipm ai apply-preset <project> --preset <id|name> [--engine all|claude,agy,codex] [--mode merge|align] [--dry-run] [--json]`：
  - 默认 `--engine all`、`--mode merge`，仅修改项目级配置；
  - `--dry-run` 只输出预览 diff 与统计，**不落盘任何文件**；
  - 支持结构化 JSON 输出（含 `ok`、`dryRun`、`mode`、`engines`、每引擎 `applied`/`skipped`/`missingSource`/`unsupportedSse`、`diffs`）。
- 同步更新 `help.rs` 帮助文案。

---

## 4. 模块四：自动扫描源头去脏（Q6）

### 4.1 `normalize_display_path` 源头剥离 `\\?\`
- 在 `src-tauri/src/models.rs::normalize_display_path` 中统一剥离 Windows verbatim 前缀：
  - `\\?\UNC\server\share`（不区分大小写）→ `\\server\share`
  - `\\?\C:\...` → `C:\...`
- 确保项目录入、自动发现、各引擎会话路径归一化均不再产生 `\\?\` 影分身。

### 4.2 扫描过滤链补齐脏目录规则
- 在 `src-tauri/src/discovery.rs`（以及 `t3code/sync.rs` 等辅助噪声判断处保持口径一致）补齐源头过滤：
  - 任意路径包含 `\.orca\bots\`（或等于 `\.orca\bots`）；
  - 任意盘符/重定向/OneDrive 路径包含 `\documents\codex\`（不仅限于 `%USERPROFILE%\Documents\Codex`）；
  - Orca 运行临时目录：`\appdata\roaming\orca\chat-scratch`、`\appdata\roaming\orca\agy-sessions`（以及已有的 `\orca\workspaces`）。

### 4.3 `aipm doctor` 只读历史自检
- 在 `doctor` 体检报告中新增只读检测项（例如 `project_path_hygiene`）：
  - 检测 `projects` 表中是否存在带 `\\?\` 前缀的路径、归一化 `path_key` 冲突的影分身记录、或命中 `.orca\bots\` / `Documents\Codex\` 的历史脏目录；
  - **仅报告告警与清理建议，绝不自动删库或删盘**。

---

## 5. 模块五：AI 项目管理器阶段 ↔ Orca 侧边栏联动收口（Q7 · Q8 · Q12）

### 5.1 映射规则与保护边界
- **沿用并固化 `should_hide_in_orca(project)`**：
  - 仅可见的 `active`（`!is_hidden && stage == "active"`）在 Orca 侧边栏显示：未注册且目录存在则 `orca repo add`，已注册但隐藏则 `orca repo unhide`。
  - `standby`、`inbox`、`archived` 或 `is_hidden == true` 均隐藏：已注册且可见则 `orca repo hide`；未注册的不导入。
- **未纳管仓库零干涉**：Orca 中未在 AI-PM `projects` 表纳管的仓库（如 `C:\Users\baozi`）永不隐藏或修改。
- **单向权威**：AI-PM 为阶段唯一真源，不在 Orca 侧边栏改动时自动反改 AI-PM 阶段。

### 5.2 补齐全部阶段变更入口
抽取统一的阶段变更 Orca 联动协调函数（遵守 `orca` 启用 + `primary_workbench != "t3"` + `settings.orca_auto_sync_stage` 门控），接入以下 **全部入口**：
1. 桌面端 `commands::update_project`（已有，接入失败/离线入队）；
2. `src-tauri/src/archive.rs`（项目归档与恢复/反归档，覆盖桌面与 CLI `aipm archive`）；
3. `src-tauri/src/bin/aipm/cmd_project.rs`（`set-stage`、`hide`、`unhide`、`update` 等凡改动 `stage` 或 `is_hidden` 的命令，CLI 侧走同步轻调用或失败入队，不阻塞出错）。

### 5.3 离线脏队列增量补偿（不做静默全量覆盖）
- 在 `data.db` `settings` 表维护待同步队列（例如 `orca_pending_stage_sync_ids`，JSON 字符串数组，存储 `project_id`）：
  - 当上述任一入口改了阶段/隐藏，但 Orca 离线、处于 backoff 或 `orca repo` 调用失败时，将该 `project_id` 幂等加入队列；
  - 若调用成功，从队列移除该 `project_id`。
- **自动补偿时机**：当 Orca 状态/概览探测到 Orca 在线且队列非空时（单次串行防重入），**仅补推队列中的项目**，成功项移出队列，绝不对未在队列中的项目做全量覆盖（保护用户在 Orca 中临时手动展开的个别 `standby` 项目）。
- **显式全量对齐**：仍由 UI「立即对齐 Orca 显隐」与 `aipm orca sync --sync-visibility [--dry-run]` 承担（执行全量对齐成功后可顺带清空已对齐项的队列）。

---

## 6. 建议改动文件清单（供研发定位）

- **Rust 后端**：
  - `src-tauri/src/models.rs`（`normalize_display_path` 剥 `\\?\`、Codex 项目级类型、AGY 新增字段、`AiPresetPayload` 三引擎扩展）
  - `src-tauri/src/codex.rs`（`<项目>/.codex/config.toml` 读写、CC-Switch 接入、SSE 拦截、非覆盖合并、项目级 `enabled = false`、自动信任、`.git/info/exclude`）
  - `src-tauri/src/antigravity.rs`（物理移除 + `~/.gemini/config/.ai-pm-disabled-mcps.json` 快照、存量 `disabled: true` 检测与自愈、按项目 `ai-pm-<slug>-<4hex>` 隔离与自动迁移、全项目写入口默认 `.git/info/exclude`）
  - `src-tauri/src/ai_discovery.rs`（三引擎套餐解析/翻译/preview/apply/`merge` vs `align`/内置预设升级）
  - `src-tauri/src/discovery.rs`（`.orca\bots\`、任意 `Documents\Codex\`、Orca 临时目录过滤）
  - `src-tauri/src/orca/actions.rs` & `src-tauri/src/orca/overview.rs`（统一入口联动 + `orca_pending_stage_sync_ids` 脏队列读写与在线自动补推）
  - `src-tauri/src/archive.rs`（归档/恢复触发 Orca 联动或入队）
  - `src-tauri/src/commands.rs` & `src-tauri/src/lib.rs`（新旧 IPC 同步注册）
  - `src-tauri/src/bin/aipm/cmd_ai.rs`、`cmd_project.rs`、`cmd_doctor.rs`、`help.rs`
- **前端**：
  - `src/types.ts`、`src/api.ts`（IPC 契约对齐）
  - `src/components/ai-config/AgyMcpPane.tsx`（修 `:935` & `:972` 拼错 + 快照停用/存量 `disabled: true` 告警 + 动态插件目录名）
  - `src/components/ai-config/CodexConfigWorkspace.tsx`（项目级/全局双层 MCP + CC-Switch 休眠库 + SSE/非覆盖 + exclude 状态）
  - `src/components/ai-config/PresetManagerModal.tsx`（三引擎分组套餐编辑/复制/预览/应用）

---

## 7. 验收标准与最小验证命令

1. **单测覆盖（所有测试使用临时目录 + 临时 SQLite，严禁触碰用户真实目录或 `data.db`）**：
   - Codex：项目级 `.codex/config.toml` 读写保注释、非覆盖跳过同名、SSE 拦截、项目级 `enabled = false` 不污染全局、自动信任、自动写 `.git/info/exclude`。
   - AGY：停用物理移除 + 快照落盘与一键还原、历史 `disabled: true` 检测与清理、插件名 `ai-pm-<slug>-<4hex>` 隔离防冲突与旧 `project-mcps/` 自动迁移、Claude→AGY 写入 `.git/info/exclude`。
   - 三引擎套餐 & CLI：旧版 Claude 预设兼容、三引擎分组 preview/apply（`merge` 与 `align`）、SSE 跳过与 `missing_source` 报告、`aipm ai presets --json` 与 `aipm ai apply-preset --dry-run --json` 端到端测试。
   - 源头去脏：`normalize_display_path` 剥 `\\?\` / `\\?\UNC\`、过滤 `.orca\bots\` 与任意盘符 `Documents\Codex\`、`aipm doctor` 脏路径只读告警。
   - Orca 联动：`archive.rs` & `cmd_project.rs` & `update_project` 统一触发、离线入队与在线仅补推队列项、未纳管仓库不受影响。
2. **全量验证命令（全部必须绿灯）**：
   ```powershell
   pnpm typecheck && pnpm test
   cargo check --manifest-path src-tauri/Cargo.toml && cargo test --manifest-path src-tauri/Cargo.toml
   cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
   ```
3. **交付边界**：仅在独立 worktree 提交干净 commit 并汇报结果；**不做 `git push`**，**不改动用户 `master` 的 7 个未暂存 FloatingBall 文件**，**不改动用户生产 `data.db` 与现网 Orca 侧边栏**。
