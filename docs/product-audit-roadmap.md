# AI 项目管理器 — 全面深度产品体检与演进路线图

> 体检基准版本：`v2.25.0`（含统一四引擎自动发现引擎）  
> 代码体量基线：前端 `src/` **82,154 行**（82 个组件文件） + Rust `src-tauri/src/` **72,436 行**（46 个源文件） = **154,590 行**  
> 本报告基于全仓库代码实测与产品访谈共识形成，作为后续分阶段执行（Phase 1 ~ Phase 4）的单一蓝图。

---

## 一、体检总览与健康画像

AI 项目管理器已经从早期的「本地项目扫描器」演进成了一套极具壁垒的**本地多引擎 AI 编程总控台**，手握四张极稀缺的底层底牌：

1. **ULTE 本地增量遥测引擎**（`telemetry.rs` + `rankings.rs`）：零云端、零 LLM Token 实时聚合 Git、四引擎会话与 `cc-switch` Token。
2. **OS 级桌面常驻入口**（`FloatingBallPage` + 0ms 预热 `SpotlightPage`）：不切主窗口就能感知限流、待介入、失败与上下文红线。
3. **四引擎统一治理面**（T3 Code / Claude Code + 隐身保险箱 / Codex CLI / Antigravity）。
4. **`aipm` 无头命令行控制面**：让 AI Agent 本身也能反查项目、记进展、跑体检与同步。

但高速迭代到 v2.25 后，也积累了典型的**「叠床架屋式复杂度」**：

| 体检维度 | 当前得分 | 核心症状（代码实证） |
| --- | :---: | --- |
| **导航与信息架构** | 6.0 / 10 | 侧边栏膨胀到 **7 个一级入口**；未高频使用的「待改池」占第 2 位；「CLI 工具箱」与「AI 资产」同类割裂；会话中心出现 **3 层嵌套 Tab**（且内部存在历史重复页）。 |
| **工作台首屏认知负荷** | 6.5 / 10 | `OverviewPage.tsx` 达 **5,905 行**，同时承载 `table / card / kanban` 三套视图 + `TodayFocusStrip` + 保存视图栏 + 右侧抽屉（1,156 行）+ 全屏详情页（4,101 行），抽屉与详情页「概览」高度重叠。 |
| **桌面极速体验（Spotlight / 悬浮球）** | 7.5 / 10 | 底座极强（0ms 唤起、Raycast 式钻取），但 Spotlight 仍停留在「查找/打开」阶段——不能**直接发 Prompt 起会话**、不能**直接记进展**、也看不到**全引擎实时状态与限流倒计时**，高频动作仍需跳回主窗口。 |
| **批量与自动化能力** | 6.0 / 10 | 单项目动作很全，但缺少「跨项目批量派发任务/巡检」与「后台轻量定时自检摘要」，很多巡检（更新雷达、交付就绪、CLI 过期）仍需人工点开页面逐个看。 |
| **工程可维护性** | 5.5 / 10 | 前 6 个前端文件合计 **21,103 行**（最大单文件 5,905 行）；前 6 个 Rust 文件合计 **32,391 行**（`t3code.rs` 达 9,312 行）；存在死代码（`TodayPage.tsx`）和 36 处历史 `clippy` 告警。 |

---

## 二、做减法清单（精简 · 合并 · 降噪）

> **减法硬红线（已对齐）**：
> 1. **四引擎平权共存**：保留完整的 Claude 隐身保险箱与四引擎独立管理页，只做视觉瘦身与去重。
> 2. **底层数据与 `aipm` 100% 兼容**：收拢低频 UI 入口（如待改池主导航）时，**不删 SQLite 表结构，不破坏 `aipm todo`、项目内轻量待办与历史备份还原**。

### 2.1 一级导航收敛：7 项 → 5 项（最高体验收益）

| 现状一级导航（7 项） | 改造后（5 项） | 调整说明 |
| --- | --- | --- |
| 1. 工作台 | **1. 工作台** | 保持核心主阵地，做内部降噪 |
| 2. 待改池（1,590 行） | *(撤出一级导航)* | 高频重心不在此；保留项目详情/抽屉内轻量待办 + `aipm todo`；如需跨项目总览，改为工作台筛选器或 CommandPalette `>` 命令按需呼出 |
| 3. 会话中心 | **2. 会话中心** | 保留四引擎平权，清除内部重复 Tab 与一次性迁移向导 |
| 4. 复盘统计 | **3. 复盘统计** | 保持不变（周报 / 排行 / Token 三合一结构很合理） |
| 5. CLI 工具箱（1,053 行） | *(合并入 AI 装备库)* | 与 Skills/MCP/Plugins 同属「全局 AI 能力资产」，合并为 AI 装备库第 5 个 Tab |
| 6. AI 资产（1,278 行） | **4. AI 装备库** | 统一承载：`更新雷达 \| 插件 \| MCP \| Skills \| CLI 工具` 五类全局资产，角标汇总更新+CLI 异常 |
| 7. 设置 | **5. 设置** | 整理内部 4 处碎片化区块（如 `settingsTab === "engines"` 目前分散在 4 个不连续位置） |

### 2.2 立即可清的死代码、重复 Tab 与一次性包袱

| 编号 | 目标文件 / 位置 | 体检发现 | 推荐动作 | 收益 |
| --- | --- | --- | --- | --- |
| **S-1** | `src/components/TodayPage.tsx` | **完全死代码**：全仓库零引用，早已被工作台替代。 | 直接删除文件。 | 零风险减负 |
| **S-2** | `src/components/AgentStealthPage.tsx:56` | `StealthStatusTab = "visible" \| "agy" \| "hidden" \| "deleted"` —— Claude 隐身页里**还残存一个历史 `agy` 子 Tab**，与会话中心独立的 `反重力会话`（`AgySessionsPane.tsx`）完全重复！ | 移除 `AgentStealthPage` 内的重复 `agy` Tab 及对应状态分支，归口给独立「反重力会话」页。 | 消除认知混乱 + 瘦身 3,816 行巨石文件 |
| **S-3** | `src/components/t3code/T3MigrationPane.tsx`（717 行） | 「跨工具迁移」是一次性低频操作，却常驻在 `T3 Code` 4 个一级子 Tab 中，导致 `会话中心 → T3 Code → 跨工具迁移` 3 层嵌套更显臃肿。 | 从 T3 子 Tab 栏移出，下沉到「设置 → 数据与维护」或 T3 页右上角「更多工具」菜单。 | T3 子 Tab 4→3，压低日常视觉噪音 |
| **S-4** | `src/components/OverviewKanbanView.tsx`（679 行）+ `OverviewPage.tsx` 看板分支 | `OverviewPage.tsx`（5,905 行）同时维护 `table / card / kanban` 三套完整渲染和拖拽状态；看板模式对 100+ 项目的本地总控台利用率低、横向滚动重且与右侧抽屉割裂。 | 从工作台主视图切换中**移除看板模式**（保留高效紧凑的「表格 + 卡片」双视图，或默认表格），清理 `kanbanLaneMode` 等耦合状态。 | `OverviewPage` 立减 ~800+ 行，逻辑大幅清爽 |
| **S-5** | `src/components/TitleBar.tsx`（763 行）+ `QuickCaptureModal.tsx` | 顶栏同时堆放：命令搜索框、快速捕获 `+`（偏向低频待改池）、脉冲红点、后台任务、更新雷达徽章、CLI 异常徽章、tmp 缓存告警、未托管 T3 条……信息密度偏高。 | 将「更新雷达 + CLI 异常」收口进统一的「AI 装备库」角标；`QuickCapture` 按钮重构为统一「快速记进展 / 发任务」或让位给 Spotlight。 | 顶栏视觉安静度显著提升 |
| **S-6** | `src/components/SettingsPage.tsx`（2,219 行） | `settingsTab === "engines"` 的 JSX 分散在 4 个不连续行段（304 / 1588 / 1795 / 1993 行），维护极易遗漏；部分低频开关（如旧 T3 发现开关、冗余外观细项）可合并收口。 | 按 Tab 连续归组并拆分 4 个子组件（`EnginesSettingsTab` / `WorkspaceSettingsTab` / `DesktopSettingsTab` / `DataSettingsTab`）。 | 设置页可读性与修改效率翻倍 |

### 2.3 工作台 × 右侧抽屉 × 全屏详情页：明确职责边界

当前单击弹出的 `ProjectMissionBlade.tsx`（1,156 行）与双击进入的 `ProjectDetailPage.tsx`（4,101 行）存在大量信息与按钮重叠。建议明确**「5 秒调度 vs 深度治理」**双层分工：

- **工作台列表（`OverviewPage`）**：只负责**快速扫视与定位**——项目名、阶段、四引擎实时脉冲状态（运行/待介入/限流/红线）、最近活跃时间、当前焦点一句、一键拉起默认引擎。弱化/折叠默认展开的冗余健康徽章与低频筛选器。
- **单击 → 右侧 `ProjectMissionBlade`（快调度抽屉，5 秒用完即走）**：
  - **保留**：3 秒恢复上下文卡片（Resume Context Card）、四引擎活跃会话条（一键续聊/接力）、快速切阶段/置顶/改当前焦点、快捷打开（编辑器/终端/目录）、**直发 Prompt 起新会话 / 记一条进展**。
  - **拿掉**：与详情页重复的完整待改列表管理、完整交付诊断细节、重型工程配置。
- **双击 → 全屏 `ProjectDetailPage`（深度治理工作站）**：
  - 专注低频但深度的能力：完整进度日志与待改项、Git 工作流与交付发布（`ProjectGitTab` + `DeliveryPanel`）、项目级 AI 配置画像（Skills / MCP / Rules / Hooks）、文档与记忆（`CLAUDE.md` / `AGENTS.md` / 规划文件）。

---

## 三、做加法清单（下一阶段高 ROI 演进蓝图）

围绕你选定的**两大高收益主航道**，充分利用现有 Rust 底座（零重复造轮子，投入小、体感提升巨大）：

### 3.1 主航道 A：Spotlight & 悬浮球「超级控制面」（ROI：★★★★★）

> **核心理念**：让你 80% 的日常高频动作（找项目、搜会话、起任务、记进展、盯限流）**完全不需要切进主窗口**，在任意写代码/看文档界面按下 `Alt+Space` 或瞥一眼悬浮球即闭环。

| 能力编号 | 功能设计 | 现有可复用底座（极低开发成本） | 用户体感提升 |
| --- | --- | --- | --- |
| **A-1** | **Spotlight 直发 Prompt 起任意引擎会话**：在 Spotlight 选中项目后直接输入 Prompt（或快捷语法 `@项目名 帮我修xxx`），Tab 选引擎（T3 / Claude / Codex / AGY），回车直接后台/新线程起跑，**不拉起主窗口**。 | 已有 `startT3Thread`、`openClaudeWithPromptTerminal`、`launchClaudeBackgroundTask`、`launchCodexBackgroundTask`、`openAgyWithPromptTerminal` | 从「切窗口→找项目→进详情→点启动」6 步缩成 **1 步 2 秒** |
| **A-2** | **Spotlight 零切屏快速记进展 & 切阶段**：支持 `#项目名 完成了xxx` 直接写入 `ProgressEntry` 并可选更新 `Current Focus`，支持快捷键直接改阶段/置顶并即时触发三方同步。 | 已有 `addProgressEntry`、`updateProject`、`syncProjectToSessions` | 随时随地沉淀进展，复盘周报素材自然丰满 |
| **A-3** | **Spotlight 顶部四引擎实时脉冲与配额条**：唤起 Spotlight 时顶部常驻一条极简胶囊条——实时显示「运行中 N / 待介入 N / 限流倒计时（含 `resetAt`）/ AGY 配额水位」，方向键或数字键一键直跳待介入会话窗口。 | 已有 `get_t3_floating_ball_snapshot`、`get_agent_stealth_overview`、`get_agy_usage`、`focus_t3_app_window` | 把 Spotlight 从「静态启动器」升级成「实时指挥条」 |
| **A-4** | **悬浮球「一划到底」轻量交互升级**：在悬浮球展开卡片里补齐 **① 限流解除桌面强提醒（倒计时归零自动亮灯+轻提示音） ② 对待回复/完成的会话一键「记一条进展」或「跨引擎接力」 ③ 极简紧凑视图开关**。 | 已有 `FloatingBallPage.tsx` 的 `resetAt` 监听、`SessionToProgressModal` 跳转事件与 `CrossEngineRelayModal` | 真正实现「悬浮球盯全局、单点即处置」 |
| **A-5** | **Spotlight 跨引擎会话全文秒搜直跳**：把目前分散在工作台搜索框里的四引擎 FTS5 对话正文检索无缝透出到 Spotlight（例如输入 `?关键词` 搜全文，回车直接 `focusT3AppWindow` / `openClaudeSessionSmart` / `openAgyResumeTerminal` / `openCodexResumeTerminal`）。 | 已有 `session_search.rs`（FTS5 四引擎全文索引） | 跨四引擎找半个月前的一段讨论只需 1 秒 |

### 3.2 主航道 B：跨项目批量调度与轻自动化（ROI：★★★★☆）

> **核心理念**：你本地管理着 **100+ 个项目**，靠人手工逐个点开检查是不可持续的；把「单项目能力」升级为「跨项目批量队列 + 后台低打扰定时巡检」，并用 `aipm` 串起桌面端与 AI Agent。

| 能力编号 | 功能设计 | 现有可复用底座 | 用户体感提升 |
| --- | --- | --- | --- |
| **B-1** | **跨项目批量任务派发器（Batch Mission Runner）**：在工作台多选项目（或按分组/阶段如全部 `Active` 项目），一键批量派发同一条受控任务——支持两种安全模式：① **批量跑只读/规范 CLI 巡检**（如 `git status` / `codegraph status` / 自定义脚本）；② **批量派发只读分析 Prompt 给后台引擎**（Claude `--bg` / Codex `exec` / T3 新线程，带并发上限与逐项状态/日志汇总抽屉）。 | 已有 `ActionJobDrawer`、多选栏、`launchClaudeBackgroundTask`、`launchCodexBackgroundTask`、`startT3Thread`、`cli_toolbox` | 管理多项目/多仓库时从「重复点 10 次」变成「一次下发、统一收口」 |
| **B-2** | **后台轻量化定时自检调度器（Daily Digest Scheduler）**：在 Rust 后台按低频周期（如每日首次唤醒或每 6 小时，零频繁唤醒、电池友好）静默执行 4 项只读巡检，**只在发现异常时汇总成一条优雅的「今日巡检摘要」**：<br>1. AI 资产更新雷达（插件 / MCP / CC-Switch Skills 新版本）<br>2. 伴生 CLI 失效/过时检测<br>3. `Active/Maintained` 项目交付就绪度告警（未推送提交 / 版本不一致 / 长期未 Code Review）<br>4. 僵尸 Worktree & 膨胀上下文线程提醒 | 已有 `check_ai_asset_updates`、`inspect_cli_toolbox`、`DeliveryPanel` 探测、`t3code::scan_worktrees`、`t3code` 上下文水位 | 彻底告别「忘记点刷新就不知道过期/漏推」，且平时零噪音 |
| **B-3** | **一键「项目体检与自动维护」组合动作（Playbook / Recipe）**：把高频多步动作编排成可复用的本地清单（支持桌面端点击 + `aipm` 命令行触发），例如：「收尾项目」= 检查未提交 Git → 记最后一条进展 → 切 `Maintained/Paused` → 同步归档 T3/Claude 会话；「启动新周巡检」= 自动发现新项目 → 刷新更新雷达 → 输出本周高优 Top 5 简报。 | 已有 `aipm` 全模块能力 + `sync_projects_to_sessions` + `rankings.rs` | 把散落的 20 个零散按钮串联成 3~5 个真正省心的端到端工作流 |
| **B-4** | **`aipm` 自动化能力补全**：新增 `aipm digest [--json]`（一键输出上述 4 维全局巡检摘要，供早间定时任务或任意 Agent 调用）与 `aipm batch run --stage active --cmd "..." [--dry-run]`（受控跨项目批量命令执行，内置 `--dry-run` 预演）。 | 已有 `src-tauri/src/bin/aipm/` 模块体系 | 让桌面端与 AI Agent 共享同一套自动化引擎 |

### 3.3 低成本顺手可做的微加分项（供按需捎带）

- **自动发现 14 天窗口可配置**：在设置页「自动发现并纳管新项目」下方加一个极简下拉（`7天 / 14天(默认) / 30天`），兼容不同工作节奏。
- **复盘报告一键复制给老板/客户**：当前 `briefing` 模式已很实用，可增加「记住上次排除的分组赛道」避免每次重新勾选。

---

## 四、ROI 总矩阵与分阶段施工路线图

```
高收益 ↑
       │   ★ Phase 1: 导航7→5 + 去重清死代码         ★ Phase 2: Spotlight & 悬浮球超级控制面
       │     (做减法·体感立竿见影·风险最低)             (做加法主航道A·每天高频省时)
       │
       │   ● Phase 4: 巨无霸文件拆分 & Clippy清零     ★ Phase 3: 跨项目批量调度 & 每日定时巡检
       │     (长期工程复利·提速未来开发)                (做加法主航道B·多项目杠杆爆发)
低收益 └────────────────────────────────────────────────────────────────────────────→
       低成本 / 快落地                                                       中高成本 / 体系建设
```

### Phase 1 — 「轻装上阵」信息架构与减法收口（已完成）
- [x] **导航 7 → 5**：将 `CLI 工具箱` 合并为 `AI 装备库` 第 5 个 Tab（合并角标）；将 `待改池` 撤出一级侧边栏（保留项目内轻量待办、`aipm todo` 与 CommandPalette 入口）。
- [x] **清理死代码与重复页**：删除 `TodayPage.tsx`；移除 `AgentStealthPage.tsx` 内部重复的 `agy` Tab；将 `T3MigrationPane` 从 T3 子 Tab 下沉至页头维护按钮弹窗。
- [x] **工作台与抽屉瘦身**：移除工作台低频 `kanban` 视图（`OverviewKanbanView.tsx` 及相关状态）；抽屉默认聚焦「进展」与快调度；顶栏收敛指向 AI 装备库。
- [x] **设置页归组**：把 `SettingsPage.tsx` 中分散在 4 处的 `engines` 区块整理归位为 4 个连续 Tab 区块。

### Phase 2 — 「零切屏指挥台」Spotlight & 悬浮球超级控制面（已完成）
- [x] **Spotlight 直发 Prompt**：支持在 Spotlight 用 `@项目名 [/引擎] Prompt` 直接启动四引擎会话（免切主窗口）。
- [x] **Spotlight 快捷记进展与全文搜索**：支持 `# [@项目名] 进展` 快速记录进展日志（可选同步更新焦点）、`? 关键词` 直接调用四引擎 FTS5 全文检索并直跳原会话窗口。
- [x] **Spotlight 顶部实时脉冲与配额条**：透出运行中 / 待介入 / 限流 `resetAt` 倒计时 / AGY 配额，一键直达待介入会话。
- [x] **悬浮球交互闭环**：新增一键「直发 Prompt」与「`#` 快速记进展」零切屏入口（联动既有 `resetAt` 解封提醒与微预览）。

### Phase 3 — 「多项目杠杆」跨项目批量调度与轻自动化（已完成）
- [x] **后台每日轻量自检调度器 + 摘要卡片**：自动整合更新雷达、CLI 过期、交付就绪、僵尸 Worktree 四项巡检，仅在有异常时推送通知中心摘要。
- [x] **`aipm digest [--json]`**：CLI 侧同步暴露全局四维只读体检摘要。
- [x] **跨项目批量任务派发器（Batch Mission Runner）**：支持在工作台多选批量执行 CLI 巡检（内置预设 + `--dry-run` 预演 + 并发上限 3 + 超时保护）或批量派发 AI Prompt + `aipm batch run` 对齐。
- [x] **组合工作流 Playbook**：在作战舱抽屉内置一键「项目收尾」向导（脏工作区显式提醒 + 可选收尾进展 + 阶段流转 + 同步归档会话）。

### Phase 4 — 「长期复利」工程底座瘦身（穿插或独立一轮）
- [ ] 按职责拆分 4 个超 4,000 行巨无霸文件：`OverviewPage.tsx`（5,905 行）、`ProjectDetailPage.tsx`（4,101 行）、`AgentStealthPage.tsx`（3,816 行）、`t3code.rs`（9,312 行，拆为 `overview / rpc / sync / worktree / context` 子模块）。
- [ ] 清零全仓库现有 36 处历史 `clippy` 告警，恢复 `cargo clippy --all-targets -- -D warnings` 绿灯门禁。

---

## 五、确认与启动建议

整套体检与路线图已全部对齐完毕。建议按 **Phase 1 → Phase 2 → Phase 3 → Phase 4** 推进：
- **Phase 1** 先把 7→5 导航合并、去重清死代码和工作台降噪落地，立刻让桌面端清爽一截，也为 Phase 2/3 腾出干净的 UI 和代码空间。
- 你审阅本方案后，直接回复 **「先做 Phase 1」**（或指定其中任意几项），我就按单分步执行并全量验证。
