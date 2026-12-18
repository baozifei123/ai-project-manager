# 以无头 CLI（`aipm`）替代独立 stdio MCP 桥接

> **状态：现役（替代 [ADR-0003](0003-standalone-stdio-mcp-bridge.md)）**

使用独立无头命令行二进制 `aipm.exe`（位于 `src-tauri/src/bin/aipm/`，与桌面端共享 `ai_project_manager_lib` 和同一 WAL 模式 `data.db`）全面替代旧版 `ai-pm-mcp.exe`。安装程序通过 NSIS 钩子将 `aipm.exe` 部署至 `%USERPROFILE%\.local\bin` 并写入用户 PATH，同时清理遗留的 `ai-pm-mcp.exe`。

采用 CLI + `--json` + `--dry-run` + Skill 的契约后，Claude Code、Codex CLI、Antigravity、T3 Code 以及本地脚本无需注册常驻 MCP Server、无需占用上下文工具表，即可按需调用全部项目、待改、日志、同步、隐身、T3 治理、复盘与排行能力；高危操作统一走 `--dry-run` 预演防误操作。

## Considered Options

- **继续维护 `ai-pm-mcp.exe`**：每多一个引擎就要重复维护一份 MCP 配置注册，且随能力扩展到 14 个模块后 MCP 工具描述膨胀、消耗大量模型上下文，也不利于人工在终端和脚本中直接调用。
- **在桌面端暴露本地 HTTP API**：依赖桌面端常驻运行，引入端口管理、鉴权和生命周期耦合问题。
