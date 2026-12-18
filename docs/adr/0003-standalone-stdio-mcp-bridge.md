# 以独立 stdio 二进制提供本地 MCP 桥接

> **状态：已替代（Superseded by [ADR-0004](0004-headless-aipm-cli-over-mcp.md)）**
> 独立 `ai-pm-mcp.exe` 已下线，由共享核心库的无头命令行 `aipm.exe` 全面替代；NSIS 安装钩子会自动清理旧版 `ai-pm-mcp.exe`，并可通过 `aipm doctor --clean-legacy-mcp` 清除历史 MCP 配置残留。以下保留原决策记录备查。

将暴露给 Claude Code 的本地 MCP Server 实现为独立轻量二进制 `ai-pm-mcp.exe`，直接读写与桌面端相同的本地 SQLite 数据库（WAL 模式），而不是在 Tauri 桌面进程内部嵌入 HTTP/SSE 服务。这样即使桌面管理器窗口关闭，Claude Code 在任意项目会话中依然可以随时查询项目上下文、新增待改项、更新状态并记录进度，且无需管理本地端口冲突或常驻托盘进程。

## Considered Options

- **桌面端内嵌 HTTP MCP Server**：需桌面应用常驻后台（与无托盘窗口策略冲突），且需要处理端口占用和重连。
- **独立 Node.js 脚本桥接**：需额外维护一套 JS SQLite 读写与 schema 同步逻辑，易与 Rust 端漂移。
