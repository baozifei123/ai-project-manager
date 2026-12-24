pub fn root_help() -> &'static str {
    r#"aipm - AI 项目管理器命令行控制面

用法:
  aipm <模块> [子命令] [参数] [--json] [--dry-run]

全局选项:
  --json                 输出结构化 JSON（供 AI Agent / 脚本解析）
  --db <path>            指定 SQLite 数据库路径（默认读取桌面端数据库）
  --t3-home <path>       指定 T3 Code 主目录（默认读取设置或 ~/.t3）
  -h, --help             查看帮助
  -V, --version          查看版本

模块总览:
  project   项目查询/改阶段/置顶/隐藏/纳管/移除/扫描
  todo      待改项（需求/Bug）列表/新增/改状态/删除
  log       项目进展日志记录与查询
  stats     本地 Token 统计、多口径排行榜与 ULTE 遥测索引状态
  search    四引擎会话全文检索（Claude / Antigravity / Codex / T3 Code）
  ai        项目 AI 配置画像只读诊断（Claude / Antigravity / Codex）
  doctor    全局环境体检（DB / 扫描根 / 四引擎就绪度 / 信任状态 / 伴生 CLI / 遗留 MCP）
  cli       本机项目伴生 CLI 台账巡检、绑定/解绑与 --help 探测
  archive   四引擎项目与会话归档、取消归档、归档超期
  fav       本地收藏夹查询/添加/移除（精选会话与项目星标，纯本地不干扰外部置顶）
  backup    全量配置/项目/待改/进展 JSON 备份导出与还原（不含敏感密钥）
  report    生成指定天数的阶段工作复盘报告（Markdown / 文本 / JSON）
  digest    四维只读全局每日巡检摘要（资产更新 / CLI / 交付提醒 / 空闲 Worktree）
  batch     跨项目受控批量命令执行（支持 --stage / --group / --dry-run 预演）
  sync      按项目阶段/隐藏/置顶同步 T3 Code 与 Claude 隐身
  restore   恢复项目及随项目收纳的四引擎会话
  stealth   Claude Agent 隐身保险箱查询/隐身/恢复/清理 tmp 缓存
  t3        T3 Code 项目/线程/摘要/Worktree 深度治理

查看子模块详细帮助:
  aipm <模块> --help"#
}

pub fn module_help(module: &str) -> &'static str {
    match module {
        "project" => {
            r#"aipm project - 项目管理

子命令:
  list    [--stage s1,s2] [--group name] [--priority high|medium|low] [--starred] [--hidden] [--query q]
  show    [<id|name|path>]                       查看项目详情上下文（默认当前目录）
  update  [<id|name|path>] [--stage ...] [--priority ...] [--group ...] [--name ...]
                           [--focus ...] [--pin|--unpin] [--star|--unstar] [--hide|--unhide] [--sync]
  add     <dir-path> [--stage active|...]        手动纳管本地目录
  remove  <id|name|path> [--dry-run]             从管理器移除并加入忽略名单（绝不删磁盘文件）
  residues                                       只读检测缓存残留和关联工作树
  scan    [--dry-run]                            统一扫描根目录与四引擎近期会话并自动纳管新项目"#
        }
        "todo" => {
            r#"aipm todo - 待改项管理

子命令:
  list    [<id|name|path>] [--global] [--all] [--status open|in_progress|done|dropped] [--priority ...]
  add     <title> [--project <target>] [--desc ...] [--kind feature|bug|polish|chore]
                  [--priority high|medium|low] [--pin]
  status  <change-id> <open|in_progress|done|dropped>
  delete  <change-id> [--dry-run]"#
        }
        "log" => {
            r#"aipm log - 项目进展日志

子命令:
  add     <content> [--project <target>] [--focus <new-goal>]
  list    [<id|name|path>] [--limit 10]"#
        }
        "stats" => {
            r#"aipm stats - 统计分析与多口径排行榜

子命令:
  tokens    [--days 7] [--from YYYY-MM-DD] [--to YYYY-MM-DD]
  rank      [--target projects|groups|sessions]
            [--lens value|potential|archived|roi|burn|health|risk|discipline|bloat|activity]
            [--days 14 | --all | --from YYYY-MM-DD --to YYYY-MM-DD]
            [--include-archived | --only-archived] [--only-gems] [--engine all|claude|codex|t3|agy]
            [--limit 20] [--json]
  telemetry [--rebuild | --rebuild-telemetry] [--dry-run] [--json]
  showcase  [--days 7 | --all | --from YYYY-MM-DD --to YYYY-MM-DD]
            [--category desktop|cli|skill|office|web|automation|knowledge]
            [--kind project|cli|skill] [--period-only] [--preset portfolio|work]
            [--format text|markdown] [--include-github] [--limit 50] [--json]

说明:
  - 项目榜支持 7 个口径：value(价值)、potential(潜力)、archived(归档复盘)、roi(投入产出)、
    burn(重投入)、health(工程交付)、risk(风险预警)。
  - 赛道榜（--target groups）按项目分组聚合，支持 4 个口径：burn(算力投入)、roi(投入产出)、
    value(资产价值)、health(健康与风险)，并输出每条赛道 Top 3 冠军。
  - 会话榜支持 4 个口径：burn(高耗)、discipline(高效纪律)、bloat(膨胀预警)、activity(深度活跃含AGY)。
  - telemetry：查看 ULTE 本地遥测索引状态；加 --rebuild 清空并全量重建（支持 --dry-run 预演）。"#
        }
        "search" => {
            r#"aipm search - 四引擎会话全文检索（Claude / AGY / Codex / T3 Code）

用法:
  aipm search <query> [--engine all|claude|agy|codex|t3] [--project <target>]
                      [--limit 20] [--full-history]
  aipm search --rebuild [--full-history]

说明:
  - 默认并发检索 Claude / Antigravity / Codex（FTS5 索引）与 T3 Code 消息。
  - --project 可将命中结果按项目路径或 T3 项目精确过滤。
  - --rebuild 仅重建/刷新本地 FTS5 会话检索索引（不返回命中列表）。"#
        }
        "ai" => {
            r#"aipm ai - 项目 AI 配置画像、更新雷达与资产治理体检

子命令:
  profile       [<id|name|path>] [--engine all|claude|agy|codex]
  check-updates [--refresh]
  assets-audit  [--kind all|skills|mcps] [--refresh] [--json]

说明:
  - profile：只读汇总指定项目（默认 cwd）的 CLAUDE.md / AGENTS.md、Skills、MCP Servers、
    Agents / Rules / Workflows 与各引擎信任状态。
  - check-updates：按需检查 Claude 插件/市场、本地固定版本 MCP（npm/PyPI/Git/Release）与
    CC-Switch GitHub 上游 Skills 是否有新版本（默认复用 24h 缓存，加 --refresh 强制实时检查）。
  - assets-audit：只读盘点全局 Skills 与 MCP 的用途归类、真实调用频次、上下文 Token 税、
    AGY 幽灵加载与回收舱状态（加 --refresh 重新扫描跨引擎历史会话日志）。"#
        }
        "doctor" => {
            r#"aipm doctor - 全局环境与四引擎健康体检

用法:
  aipm doctor [--json]
  aipm doctor --clean-legacy-mcp [--dry-run] [--json]
  aipm doctor --mcp-health [--json]
  aipm doctor --probe-mcp [--dry-run] [--json]
  aipm doctor --repair-codex-paths [--dry-run] [--json]
  aipm doctor --rebuild-telemetry [--dry-run] [--json]

说明:
  - 默认只读体检数据库状态、扫描根目录、四引擎 CLI 可用性与信任覆盖率、
    项目伴生 CLI 陈旧/缺失计数、ULTE 本地遥测索引健康度，以及旧版 ai-project-manager MCP 残留状态。
  - --clean-legacy-mcp：从 ~/.claude.json、~/.gemini/config/mcp_config.json、
    ~/.codex/config.toml 和 T3 环境（需在线，通过 RPC）移除旧版 ai-project-manager MCP 条目
    （原子写回 / toml_edit 无损保留注释，并自动备份 .ai-pm.bak；建议先 --dry-run）。
  - --mcp-health：只读核对 Codex、插件、T3 环境和 CC Switch，不启动服务。
  - --probe-mcp：用普通用户权限初始化已启用的 MCP（会启动程序或连接远程服务，不调用工具）。--dry-run 仅列配置。
  - --repair-codex-paths：修复 Windows 商店版 Codex 更新后的失效路径（先用 --dry-run 预览）。
  - --rebuild-telemetry：清空并全量重建 ULTE 本地遥测索引库（支持 --dry-run 预演）。"#
        }
        "cli" => {
            r#"aipm cli - 项目伴生 CLI 与本机工具台账

子命令:
  list    [--probe]                              列出已绑定项目 CLI、陈旧状态、未归属 ~/.local/bin 工具及第三方 CLI Skill
                                                 加 --probe 时并发实测各命令 --version（默认 0 子进程）
  bind    <command> [--project <target>] [--install <cmd>] [--skill <name>] [--version-args <args>]
                                                 为项目绑定（或更新）伴生 CLI 配置
  unbind  [<id|name|path>]                       解除项目的伴生 CLI 绑定
  help    <command>                              探测指定命令的 --help 输出"#
        }
        "archive" => {
            r#"aipm archive [--project <ID|名称|路径>] [--session <引擎:ID>]
             [--stale-days <1..3650>] [--sessions-only]
             [--restore [--restore-stage inbox|active|standby]]
             [--dry-run] [--json] [--t3-home <路径>]

项目和会话可重复指定或用逗号分隔。引擎为 t3、claude、agy、codex。
默认归档，--restore 取消归档。--stale-days 按天归档超期会话，可用 --project 限定范围。
aipm archive --stale-days 30 --sessions-only --dry-run
aipm archive --session t3:abc,codex:def --restore"#
        }
        "backup" => {
            r#"aipm backup - 本地配置与项目数据 JSON 备份/还原

子命令:
  snapshots [--json] [--dry-run]                 列出本地快照
  restore-snapshot <文件名> [--json] [--dry-run]   还原前自动创建安全快照，预览只校验
  export  <output.json>                          导出全量备份 JSON（自动排除飞书机器人密钥/Webhook）
  import  <input.json> [--dry-run]               从备份 JSON 还原（先 --dry-run 校验与预览条数）"#
        }
        "report" => {
            r#"aipm report - 生成多维工作复盘报告

用法:
  aipm report [--days 1|2|3|7|14|30 | --all | --from YYYY-MM-DD --to YYYY-MM-DD]
              [--mode workload|briefing|audit]
              [--exclude-group 游戏副业,未分类]
              [--output <file.md>] [--json]

说明:
  - workload（默认）：四维工作量复盘（新增项目、代码增删行数、四引擎会话/Token、按日节奏与在途项目）。
  - briefing：对外汇报周报（按业务赛道归类、支持 --exclude-group 过滤副业、自动折叠琐碎 commit）。
  - audit：精力与效率审计（上下文切换密度、赛道算力配比、纯对话未提交尾账）。"#
        }
        "sync" => {
            r#"aipm sync - 工作台 ↔ 会话中心双向无损联动

用法:
  aipm sync [<id|name|path>] [--all] [--pull] [--restore-claude] [--dry-run]

说明:
  - 默认：单项目或 --all 全量三方基线双向同步（AI-PM ↔ T3 Code 置顶/归档/解归档 + 级联 T3 线程快照 + Claude 隐身保险箱）。
  - --pull：仅执行 T3 Code → AI-PM 的反向状态拉取（置顶与归档/恢复同步到 AI-PM，不写 T3）。
  - 默认跳过运行中会话、绝不删除历史对话。建议批量执行前先加 --dry-run 预演。"#
        }
        "restore" => {
            r#"aipm restore - 恢复单个项目的关联会话

用法:
  aipm restore [<id|name|path>] [--dry-run]

说明:
  恢复项目及随项目收纳的 T3、Claude、Codex 和 AGY 会话。没有快照时仅恢复项目。
  运行中的会话会跳过。T3 离线时记录待同步操作。"#
        }
        "stealth" => {
            r#"aipm stealth - Claude Agent 隐身保险箱与缓存治理

子命令:
  status     [--project <target>]
  hide       [--project <target> | --ids id1,id2] [--force-working] [--dry-run]
  restore    [--project <target> | --ids id1,id2] [--pin|--no-pin]
  clean-tmp  [--dry-run]                         安全清理已停止任务的 tmp/ 缓存"#
        }
        "t3" => {
            r#"aipm t3 - T3 Code 深度治理

子命令:
  status                                         查看 T3 环境与线程/项目统计
  projects        [--archived] [--unmanaged]     列出 T3 项目或未纳管候选目录
  threads         [--project <target>] [--status active|running|settled|archived|all]
                  [--bloated] [--query <q>] [--limit 30]
  thread-action   <archive|unarchive|settle|unsettle|pin|unpin|delete>
                  --ids id1,id2 [--include-running] [--include-pinned] [--dry-run]
  project-action  <archive|unarchive|pin|unpin> --ids id1,id2 [--dry-run]
  summary         <thread-id>                    提取单条 T3 线程摘要
  worktrees scan                                 扫描孤立/陈旧 Worktree 目录
  worktrees clean --paths p1,p2 [--force-dirty] [--dry-run]"#
        }
        "digest" => {
            r#"aipm digest - 全局四维只读巡检摘要

用法:
  aipm digest [--refresh] [--json]

说明:
  汇总 AI 资产更新雷达（默认读 24h 缓存，--refresh 实时检测）、伴生 CLI 过时/缺失、
  进行中（active）项目交付就绪度提醒与可安全回收的空闲 T3 Worktree。"#
        }
        "batch" => {
            r#"aipm batch - 跨项目受控批量命令执行器

用法:
  aipm batch run --cmd "<命令>" [--stage active,standby] [--group <赛道>]
                 [--projects id1,name2] [--concurrency 3] [--timeout 30]
                 [--dry-run] [--json]

说明:
  - 默认作用于 active 阶段未隐藏项目，并发上限 1~4（默认 3），单项目超时自动中止。
  - 强烈建议先带 --dry-run 预演目标项目列表。"#
        }
        "fav" => {
            r#"aipm fav - 本地收藏夹（精选会话与项目星标）

子命令:
  list    [--kind session|project|all] [--engine claude|codex|agy|t3] [--tag <标签>] [--query <关键词>] [--json]
  add     <engine:id | 项目ID/名/路径> [--kind session|project] [--title <标题>] [--note <备注>] [--tags t1,t2] [--project <项目名>]
  remove  <engine:id | 项目ID/名/路径> [--kind session|project]

说明:
  - 收藏纯本地存储在 SQLite 中，不污染外部引擎置顶状态，跨归档常驻（项目亦可用 aipm project update --star|--unstar）。"#
        }
        _ => root_help(),
    }
}
