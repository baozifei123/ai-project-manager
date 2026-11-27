# 采用 Tauri v2 + React + TypeScript + SQLite 桌面架构

选择 Tauri v2 作为独立桌面应用框架，由 Rust 后端承担本地文件系统扫描、Git/CodeGraph 探针与 SQLite 持久化，前端使用 React + TypeScript 构建界面。相比 Electron，Tauri 复用 Windows 11 原生 WebView2，启动更快、常驻内存与安装包体积小一个数量级，且开发机已具备 Rust 工具链与 Node 环境；代价是需要维护一层 Rust/TS 之间的 Tauri IPC 命令边界。
