# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

**AI 项目管理器 (AI Project Manager)** is a Windows-first desktop control plane for local AI coding workflows, built with **Tauri v2 + Rust + SQLite** on the backend and **React 19 + TypeScript + Tailwind CSS v4** on the frontend.

Before adding domain concepts or renaming UI/model terms, check `GLOSSARY.md` for canonical terminology (e.g., `Project`, `Lifecycle Stage`, `Current Focus`, `Change Item`, `Delivery Readiness`, `Review Anchor`) and `docs/adr/` for core architectural decisions.

## Common Commands

Package manager is **pnpm** (`pnpm-lock.yaml`).

### Frontend (Vite / TypeScript / Vitest)
- `pnpm dev` — Start Vite dev server on `http://localhost:1420` (strict port; used by Tauri `beforeDevCommand`).
- `pnpm typecheck` — Run `tsc --noEmit` across `src/`.
- `pnpm build` — Run `tsc && vite build` into `dist/`.
- `pnpm test` — Run all frontend unit tests (`vitest run`).
- `pnpm vitest run src/lib/overviewUtils.test.ts` — Run a single frontend test file.
- `pnpm vitest run -t "pattern"` — Run frontend tests matching a name pattern.

### Desktop App & Rust Backend (`src-tauri/`)
- `pnpm tauri dev` — Launch the full Tauri desktop app with Vite HMR.
- `pnpm build:installer` — Build release `ai-pm-mcp` binary first, then bundle the Windows NSIS installer (`tauri build --bundles nsis`). **Important:** `src-tauri/tauri.conf.json` bundles `target/release/ai-pm-mcp.exe` as a resource, so `ai-pm-mcp` must be built in release mode before `tauri build`.
- `cargo check --manifest-path src-tauri/Cargo.toml` — Fast compile check for lib + both binaries.
- `cargo test --manifest-path src-tauri/Cargo.toml` — Run all Rust tests across the library and `ai-pm-mcp` binary.
- `cargo test --manifest-path src-tauri/Cargo.toml --lib <test_name>` — Run a single library unit test (e.g., `parse_porcelain_z` or `db::tests::`).
- `cargo test --manifest-path src-tauri/Cargo.toml --bin ai-pm-mcp` — Run MCP bridge integration tests (`test_mcp_full_tool_flow`).

There is no configured ESLint/Prettier script; TypeScript strictness (`strict`, `noUnusedLocals`, `noUnusedParameters`, `noFallthroughCasesInSwitch`) in `tsconfig.json` and `cargo test`/`cargo check` are the primary verification gates.

## Architecture

### Dual-Binary Design & Centralized Storage
Per `docs/adr/0001-centralized-local-storage.md` and `docs/adr/0003-standalone-stdio-mcp-bridge.md`, `src-tauri/Cargo.toml` exposes one shared library (`ai_project_manager_lib`) and two binaries:
1. **`ai-project-manager`** (`src-tauri/src/main.rs` -> `lib.rs`): Tauri v2 desktop app with system tray, single-instance guard, window geometry persistence, and global shortcuts (`Alt+Shift+P` toggle window, `Alt+Shift+H` toggle Agent View stealth).
2. **`ai-pm-mcp`** (`src-tauri/src/bin/ai-pm-mcp.rs`): Standalone stdio JSON-RPC MCP server registered into `~/.claude.json` so Claude Code can access project data even when the desktop window is closed. Exposes 6 tools: `list_projects`, `get_project_context`, `create_change_item`, `update_change_item_status`, `add_progress_entry`, `get_token_usage_summary`.

Both binaries access the same bundled-SQLite database (`%APPDATA%\com.local.ai-project-manager\data.db`, overridable for `ai-pm-mcp` via `AI_PM_DB_PATH`) opened in **WAL mode** with `foreign_keys = ON` and `busy_timeout = 5000`. Metadata, progress logs, change items, and token caches live in this central DB rather than polluting managed repositories; managed repos are only written to on explicit user actions (e.g., setting `worktree.bgIsolation`, syncing release policy to `CLAUDE.md`, Git operations, or editing `.claude/` / `.mcp.json`).

### IPC & Event Boundary
- **Commands (Request/Response):** `src/api.ts` (typed `invoke(...)` wrappers) → registered in `src-tauri/src/lib.rs` (`tauri::generate_handler![...]`) → thin handlers in `src-tauri/src/commands.rs` → domain modules.
- **Serialization contract:** Rust IPC structs in `src-tauri/src/models.rs` (and module-local DTOs) use `#[serde(rename_all = "camelCase")]` and mirror `src/types.ts`. Keep both sides in sync when adding or modifying commands/fields.
- **Events (Backend → Frontend):**
  - `action-job-event` (`actions.rs` → `App.tsx` / `ActionJobDrawer`): streams stdout/stderr lines and status for background `codegraph` jobs.
  - `agent-stealth-changed` / `agent-stealth-error` (`lib.rs` → `App.tsx`): emitted when global stealth is toggled via tray or `Alt+Shift+H`.
  - `tray-refresh` (`lib.rs` → `App.tsx`): triggers a full scan from the system tray menu.

### Rust Backend Modules (`src-tauri/src/`)
- `db.rs` — Thread-safe `Database` (`Arc<Mutex<Connection>>`), schema initialization, idempotent `ALTER TABLE` column migrations, one-time `sort_order` backfill, CRUD, backup export/import, and token cache tables (`jsonl_token_range_cache`, legacy `jsonl_token_cache`).
- `models.rs` — Shared domain structs, enums, and Windows path normalization (`normalize_display_path`, `path_key`).
- `scanner.rs` — Parallel (`rayon`) scan-root discovery and read-only project probes: Git state (including linked worktree `.git` files), AI Init / `worktree.bgIsolation` precedence (`.claude/settings.local.json` overrides `.claude/settings.json`), CodeGraph index freshness vs. latest commit, Delivery Readiness (GitHub remote, three-source version alignment across Git tags / manifest files / release artifacts, Review Anchor delta, merged branches), and Planning Artifacts.
- `claude_config.rs` — Reads and safely modifies Claude Code ecosystem files (`~/.claude.json`, `.mcp.json`, `.claude/settings[.local].json`, `.claude/{skills,commands,agents,workflows,rules}`, project docs/memory). All JSON writes use `write_json_atomically_with_backup` (`.ai-pm.bak`). MCP views are intentionally sanitized (transport + command/host summary only — never secret values).
- `agent_stealth.rs` — Serialized (`STEALTH_OP_LOCK`) hiding/restoring/pinning/protecting of Claude Code Agent View sessions across `~/.claude/jobs`, `pins.json`, `daemon/roster.json`, `sessions/`, and vault `~/.claude/jobs-stealth/manifest.json`.
- `token_usage.rs`, `token_usage_range.rs`, `token_usage_series.rs` — Token analytics pipeline. `token_usage_series.rs` prefers read-only `~/.cc-switch/cc-switch.db` (`SQLITE_OPEN_READ_ONLY`, combining `proxy_request_logs` with historical rollups without double-counting) when available, and falls back to parsing `~/.claude/projects/**/*.jsonl` via `token_usage_range.rs` with mtime/size-keyed SQLite caching (serialized by `SCAN_LOCK`).
- `actions.rs` & `git_ops.rs` — External process execution (always using `CREATE_NO_WINDOW` on Windows to avoid console flashes), terminal/editor/explorer/Claude CLI launchers, Git workflow (`git status --porcelain=v1 -z` for verbatim Unicode/Chinese filenames), GitHub CLI (`gh`) calls, release artifact archiving, Windows `HKCU\...\Run` startup toggle, and streaming CodeGraph jobs.

### Frontend Structure (`src/`)
- `src/App.tsx` — Root state coordinator (`projects`, `settings`, `stealthOverview`, `jobs`, `toasts`, active tab / selected project without a URL router). Uses two-phase startup loading (`listProjectsFast` from SQLite immediately, then background `scanAllProjects`), throttled window-focus refresh (15s), background auto-hide scheduler, global in-app keyboard shortcuts (`Ctrl+K`, `Ctrl+Shift+N`, `Ctrl+B`, `Ctrl+1..6`, `/`, `?`), `PageErrorBoundary`, and `React.lazy` code-splitting for secondary pages and modals.
- `src/api.ts` & `src/types.ts` — Complete Tauri IPC client and TypeScript data contracts.
- `src/lib/` — Pure TypeScript domain/formatting/aggregation utilities (`overviewUtils.ts`, `stealthUtils.ts`, `promptBundle.ts`, `tokenHeatmap.ts`) where frontend unit tests live.
- `src/styles.css` — Tailwind CSS v4 (`@import "tailwindcss"`) with light/dark `.dark` variant and `data-preset` CSS custom properties applied to `document.documentElement`.

## Key Conventions & Gotchas

- **Path matching on Windows:** Always normalize paths through `models::path_key` (Rust) or `normalizeWinPathKey` in `src/lib/stealthUtils.ts` (TS) when keying or comparing project paths across SQLite, Claude sessions, and Agent Stealth.
- **Windows subprocess hygiene:** Spawned background commands (`git`, `gh`, `reg`, `codegraph`, etc.) must set `.creation_flags(CREATE_NO_WINDOW)` under `#[cfg(windows)]` so no blank console window flashes.
- **Database schema evolution:** New columns are added via idempotent `ALTER TABLE` statements in `db::Database::init_schema` rather than external migration tools; preserve backward compatibility with existing `data.db` files and `BackupPayload` JSON export/import.
- **Claude config safety:** Never write `~/.claude.json` or `.claude/settings*.json` directly without `write_json_atomically_with_backup`, and keep MCP inspection views free of env vars/tokens.
- **Project settings:** `.claude/settings.json` sets `"worktree": { "bgIsolation": "none" }` for this repo.
