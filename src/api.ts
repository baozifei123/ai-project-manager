import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import type {
  AgentSessionEntry,
  AgentStealthOverview,
  AgyCliStatus,
  AgyMarketplacePluginItem,
  AgyMcpSyncSelection,
  AgySessionEntry,
  AgySyncReport,
  AgyTrustOverview,
  AgyUsageReport,
  AiConfigPreset,
  AiEngine,
  AiPresetPayload,
  AppSettings,
  BackupSnapshot,
  AutostartStatus,
  BatchActionReport,
  BatchCommandReport,
  BookmarkRecord,
  ChangeItem,
  ChangeKind,
  ChangeStatus,
  ClaudeTrustFixReport,
  ClaudeTrustOverview,
  CleanTmpReport,
  CliCommandTree,
  CliRunResult,
  CliToolboxOverview,
  CodexCliStatus,
  CodexSessionEntry,
  CodexTrustOverview,
  CodexTrustReport,
  CompanionCliConfig,
  CuratedSkillItem,
  DiscoveredAgentDir,
  DiscoveryCandidateItem,
  ExternalLocalSkillItem,
  FloatingBallDisplayMode,
  FloatingBallThemeMode,
  GitMergeResult,
  GitWorkflowSnapshot,
  GithubRepoVisibilityInfo,
  GlobalChangeItem,
  GlobalDigestReport,
  HibernateReport,
  IgnoredDirectory,
  JobsTmpStats,
  LifecycleStage,
  MarketplacePluginItem,
  OnlineSkillItem,
  PeriodReport,
  PluginInstallResult,
  PresetApplyPreview,
  Priority,
  ProgressEntry,
  ProjectAgyProfile,
  ProjectAiProfile,
  ProjectCodexProfile,
  McpHealthAction,
  McpHealthReport,
  McpMonitorNotice,
  McpProbeResult,
  ProjectDetail,
  ProjectDiscoveryReport,
  DirectoryReport,
  ProjectResidue,
  ProjectDocsAndMemory,
  ProjectKind,
  ProjectView,
  RecoverableAgentSession,
  RestoreDeletedReport,
  SessionIndexStats,
  SessionSearchResponse,
  SessionSummaryExtract,
  SkillSecurityReport,
  SkillSyncReport,
  RunbookCommand,
  ScanRoot,
  SessionLinkageSyncReport,
  SkillItemInfo,
  SpotlightShortcutStatus,
  StealthActionReport,
  T3BatchActionReport,
  T3BatchStartThreadsRequest,
  T3CliStatus,
  T3EnvironmentStatus,
  T3ExportMarkdownReport,
  T3ExportMarkdownRequest,
  T3FloatingBallSnapshot,
  T3ImportProjectsRequest,
  T3MessageSearchHit,
  T3SearchResponse,
  SearchOptions,
  SearchScope,
  T3MigrationExecuteRequest,
  T3MigrationPlanItem,
  T3MigrationPlanRequest,
  T3NativeImportCandidate,
  T3NativeImportRequest,
  T3Overview,
  T3ProjectActivitySummary,
  T3ProjectBatchRequest,
  T3ThreadBatchRequest,
  T3ThreadItem,
  T3ThreadLaunchReport,
  T3ThreadPreview,
  T3WorktreeCleanRequest,
  T3WorktreeScanReport,
  UnmanagedT3ProjectCandidate,
  ExternalSessionItem,
  TokenCacheStats,
  TokenUsageOverview,
  TokenUsageSeriesOverview,
  TokenUsageSeriesQuery,
  TokenRangeOverview,
  TokenSessionLeaderboard,
  AiUpdateRadarReport,
  AssetActionReport,
  AssetEnginePatch,
  AssetGovernanceSnapshot,
  GlobalAiAssetsInventory,
  PluginUpdateExecResult,
  ProjectValueTier,
  RankingsRequest,
  RankingsSnapshot,
  RetroArchiveRecord,
  SaveRetroArchiveInput,
  ShowcaseMilestoneRecord,
  ShowcaseOverrideRecord,
  ShowcaseRequest,
  ShowcaseSnapshot,
  AddShowcaseMilestoneInput,
  UpsertBookmarkInput,
  UpsertShowcaseOverrideInput,
  TelemetryStatus, ArchiveRequest, ArchiveActionReport,
} from "./types";

export const api = {
  applyArchiveAction: (request: ArchiveRequest) => invoke<ArchiveActionReport>("apply_archive_action", { request }),
  archiveAgySessions: (ids: string[]) => invoke<ArchiveActionReport>("archive_agy_sessions", { ids }),
  restoreAgySessions: (ids: string[]) => invoke<ArchiveActionReport>("restore_agy_sessions", { ids }),
  retryPendingArchives: () => invoke<boolean>("retry_pending_archives"),
  listProjectsFast: () => invoke<ProjectView[]>("list_projects_fast"),
  scanAllProjects: () => invoke<ProjectView[]>("scan_all_projects"),
  refreshProjectView: (projectId: string) =>
    invoke<ProjectView>("refresh_project_view", { projectId }),
  getProjectDetail: (projectId: string) =>
    invoke<ProjectDetail>("get_project_detail", { projectId }),
  addManualProject: (path: string) =>
    invoke<ProjectView>("add_manual_project", { path }),
  batchAddManualProjects: (paths: string[]) =>
    invoke<BatchActionReport>("batch_add_manual_projects", { paths }),
  listChildDirectories: (parentPath: string) =>
    invoke<string[]>("list_child_directories", { parentPath }),
  listUnmanagedAgentViewDirs: () =>
    invoke<DiscoveredAgentDir[]>("list_unmanaged_agent_view_dirs"),
  listUnmanagedSessionDirs: () =>
    invoke<DiscoveryCandidateItem[]>("list_unmanaged_session_dirs"),
  runProjectDiscovery: (dryRun = false) =>
    invoke<ProjectDiscoveryReport>("run_project_discovery", { dryRun }),
  getGlobalDigest: (refreshUpdates = false) =>
    invoke<GlobalDigestReport>("get_global_digest", { refreshUpdates }),
  runBatchCommandOnProjects: (
    projectIds: string[],
    command: string,
    opts?: { dryRun?: boolean; maxConcurrency?: number; timeoutSecs?: number }
  ) =>
    invoke<BatchCommandReport>("run_batch_command_on_projects", {
      projectIds,
      command,
      dryRun: opts?.dryRun ?? false,
      maxConcurrency: opts?.maxConcurrency ?? 3,
      timeoutSecs: opts?.timeoutSecs ?? 30,
    }),
  createProjectScaffold: (input: {
    parentDir: string;
    folderName: string;
    displayName?: string;
    stage?: LifecycleStage;
    initGit: boolean;
    addGitignore: boolean;
    setBgIsolationNone: boolean;
    writeReleasePolicy: boolean;
    aiPresetId?: string | null;
    aiPresetScope?: "local" | "shared" | null;
  }) => invoke<ProjectView>("create_project_scaffold", { input }),
  updateProject: (input: {
    id: string;
    displayName?: string;
    stage?: LifecycleStage;
    projectKind?: ProjectKind;
    priority?: Priority;
    groupName?: string;
    currentFocus?: string;
    tags?: string[];
    isPinned?: boolean;
    isHidden?: boolean;
    skipGithubCheck?: boolean;
    skipVersionCheck?: boolean;
    skipReviewCheck?: boolean;
    customCommands?: RunbookCommand[];
    preferredAiEngine?: "" | AiEngine;
  }) => invoke<ProjectView>("update_project", { input }),
  relocateProject: (projectId: string, newPath: string) =>
    invoke<ProjectView>("relocate_project", { projectId, newPath }),
  ignoreProject: (projectId: string, reason?: string) =>
    invoke<void>("ignore_project", { projectId, reason: reason ?? null }),
  deleteProject: (projectId: string) =>
    invoke<void>("delete_project", { projectId }),
  removeProjectFromManager: (projectId: string) =>
    invoke<boolean>("remove_project_from_manager", { projectId }),

  // Scan roots & ignored directories
  inspectProjectDirs: () => invoke<DirectoryReport>("inspect_project_dirs"),
  cleanProjectResidue: (preview: ProjectResidue, recycle: boolean) =>
    invoke<void>("clean_project_residue", { preview, recycle }),
  listScanRoots: () => invoke<ScanRoot[]>("list_scan_roots"),
  addScanRoot: (path: string) => invoke<ScanRoot>("add_scan_root", { path }),
  toggleScanRoot: (id: string, enabled: boolean) =>
    invoke<void>("toggle_scan_root", { id, enabled }),
  deleteScanRoot: (id: string) => invoke<void>("delete_scan_root", { id }),
  listIgnoredDirectories: () =>
    invoke<IgnoredDirectory[]>("list_ignored_directories"),
  unignoreDirectory: (id: string) =>
    invoke<void>("unignore_directory", { id }),

  // Progress
  addProgressEntry: (projectId: string, content: string) =>
    invoke<ProgressEntry>("add_progress_entry", { projectId, content }),
  updateProgressEntry: (id: string, content: string) =>
    invoke<ProgressEntry>("update_progress_entry", { id, content }),
  deleteProgressEntry: (id: string) =>
    invoke<void>("delete_progress_entry", { id }),

  // Change items
  listGlobalChangeItems: (includeClosed: boolean) =>
    invoke<GlobalChangeItem[]>("list_global_change_items", { includeClosed }),
  listProjectOpenChanges: (projectId: string) =>
    invoke<ChangeItem[]>("list_project_open_changes", { projectId }),
  createChangeItem: (input: {
    projectId: string;
    title: string;
    description?: string;
    kind?: ChangeKind;
    priority?: Priority;
    tags?: string[];
    pinToTop?: boolean;
  }) => invoke<ChangeItem>("create_change_item", { input }),
  updateChangeItem: (input: {
    id: string;
    title?: string;
    description?: string;
    kind?: ChangeKind;
    priority?: Priority;
    status?: ChangeStatus;
    tags?: string[];
  }) => invoke<ChangeItem>("update_change_item", { input }),
  batchMarkInProgress: (ids: string[]) =>
    invoke<void>("batch_mark_in_progress", { ids }),
  batchMarkDone: (ids: string[]) =>
    invoke<number>("batch_mark_done", { ids }),
  reorderProjects: (orderedIds: string[]) =>
    invoke<void>("reorder_projects", { orderedIds }),
  deleteChangeItem: (id: string) => invoke<void>("delete_change_item", { id }),
  restoreChangeItem: (item: ChangeItem) =>
    invoke<ChangeItem>("restore_change_item", { item }),
  reorderChangeItems: (projectId: string, orderedIds: string[]) =>
    invoke<ChangeItem[]>("reorder_change_items", { projectId, orderedIds }),
  promoteChangeItemToNext: (id: string) =>
    invoke<ChangeItem>("promote_change_item_to_next", { id }),

  // Planning artifacts
  readPlanningArtifact: (projectId: string, relativePath: string) =>
    invoke<string>("read_planning_artifact", { projectId, relativePath }),

  // Quick actions
  openInExplorer: (path: string) => invoke<void>("open_in_explorer", { path }),
  openInEditor: (path: string) => invoke<void>("open_in_editor", { path }),
  openInTerminal: (path: string) => invoke<void>("open_in_terminal", { path }),
  openClaudeInitTerminal: (projectPath: string) =>
    invoke<void>("open_claude_init_terminal", { projectPath }),
  openClaudeContinueTerminal: (projectPath: string) =>
    invoke<void>("open_claude_continue_terminal", { projectPath }),
  runGitInit: (projectId: string) =>
    invoke<[string, ProjectView]>("run_git_init", { projectId }),
  openUrlInBrowser: (url: string) =>
    invoke<void>("open_url_in_browser", { url }),
  runGitPush: (projectId: string) =>
    invoke<[string, ProjectView]>("run_git_push", { projectId }),
  createGithubRepo: (
    projectId: string,
    repoName: string,
    isPrivate: boolean
  ) =>
    invoke<[string, ProjectView]>("create_github_repo", {
      projectId,
      repoName,
      isPrivate,
    }),
  createGitTag: (
    projectId: string,
    tagName: string,
    message: string | null,
    pushToRemote: boolean
  ) =>
    invoke<[string, ProjectView]>("create_git_tag", {
      projectId,
      tagName,
      message,
      pushToRemote,
    }),
  syncManifestVersions: (projectId: string, version: string) =>
    invoke<[string, ProjectView]>("sync_manifest_versions", {
      projectId,
      version,
    }),
  archiveReleaseArtifact: (input: {
    projectId: string;
    sourcePath: string | null;
    toolName: string;
    version: string;
    suffix: string | null;
    alsoZip: boolean;
    syncManifests: boolean;
    createTag: boolean;
    pushTag: boolean;
  }) => invoke<[string, ProjectView]>("archive_release_artifact", { input }),
  trashReleaseArtifacts: (projectId: string, filePaths: string[]) =>
    invoke<[string, ProjectView]>("trash_release_artifacts", {
      projectId,
      filePaths,
    }),
  ensureReleaseGitignore: (projectId: string) =>
    invoke<[string, ProjectView]>("ensure_release_gitignore", { projectId }),
  syncReleasePolicyToProjectClaudeMd: (projectId: string) =>
    invoke<[string, ProjectView]>("sync_release_policy_to_project_claude_md", {
      projectId,
    }),
  removeReleasePolicyFromProjectClaudeMd: (projectId: string) =>
    invoke<[string, ProjectView]>(
      "remove_release_policy_from_project_claude_md",
      { projectId }
    ),
  migrateClaudeMdToAgentsMd: (projectId: string) =>
    invoke<[string, ProjectView]>("migrate_claude_md_to_agents_md", {
      projectId,
    }),
  removeWorktreeBgIsolation: (projectId: string) =>
    invoke<[string, ProjectView]>("remove_worktree_bg_isolation", {
      projectId,
    }),
  runCommandInTerminal: (projectId: string, command: string) =>
    invoke<void>("run_command_in_terminal", { projectId, command }),
  pickArtifactFile: async (defaultPath?: string): Promise<string | null> => {
    const selected = await open({
      title: "选择要规范命名的安装包或工具文件",
      multiple: false,
      defaultPath,
    });
    return typeof selected === "string" ? selected : null;
  },
  deleteMergedBranches: (projectId: string, branches: string[]) =>
    invoke<[string, ProjectView]>("delete_merged_branches", {
      projectId,
      branches,
    }),
  markProjectReviewed: (projectId: string) =>
    invoke<ProjectView>("mark_project_reviewed", { projectId }),
  markProjectInitChecked: (projectId: string) =>
    invoke<ProjectView>("mark_project_init_checked", { projectId }),
  setWorktreeBgIsolationNone: (
    projectId: string,
    scope?: "shared" | "local"
  ) =>
    invoke<[string, ProjectView]>("set_worktree_bg_isolation_none", {
      projectId,
      scope: scope ?? null,
    }),
  startCodegraphJob: (projectId: string, mode: "init" | "index") =>
    invoke<string>("start_codegraph_job", { projectId, mode }),

  // Batch actions
  batchUpdateStage: (projectIds: string[], stage: LifecycleStage) =>
    invoke<BatchActionReport>("batch_update_stage", { projectIds, stage }),
  batchUpdatePriority: (projectIds: string[], priority: Priority) =>
    invoke<number>("batch_update_priority", { projectIds, priority }),
  batchUpdateGroup: (projectIds: string[], groupName: string | null) =>
    invoke<number>("batch_update_group", { projectIds, groupName }),
  batchUpdateHidden: (projectIds: string[], isHidden: boolean) =>
    invoke<number>("batch_update_hidden", { projectIds, isHidden }),
  renameProjectGroup: (oldName: string, newName: string) =>
    invoke<number>("rename_project_group", { oldName, newName }),
  batchSetBgIsolationNone: (
    projectIds: string[],
    scope?: "shared" | "local"
  ) =>
    invoke<BatchActionReport>("batch_set_bg_isolation_none", {
      projectIds,
      scope: scope ?? null,
    }),
  startBatchCodegraphJob: (projectIds: string[]) =>
    invoke<string>("start_batch_codegraph_job", { projectIds }),

  // AI Profile: Skills, MCP, Docs & Memory
  getProjectAiProfile: (projectId: string) =>
    invoke<ProjectAiProfile>("get_project_ai_profile", { projectId }),
  listGlobalSkills: () => invoke<SkillItemInfo[]>("list_global_skills"),
  importGlobalSkill: (projectId: string, skillDirName: string) =>
    invoke<string>("import_global_skill", { projectId, skillDirName }),
  removeProjectSkill: (projectId: string, skillDirName: string) =>
    invoke<string>("remove_project_skill", { projectId, skillDirName }),
  setProjectDisabledMcpServers: (
    projectId: string,
    disabledNames: string[]
  ) =>
    invoke<void>("set_project_disabled_mcp_servers", {
      projectId,
      disabledNames,
    }),
  upsertProjectMcpServer: (
    projectId: string,
    input: {
      name: string;
      transport: "stdio" | "http" | "sse";
      command?: string;
      args?: string[];
      url?: string;
    }
  ) => invoke<string>("upsert_project_mcp_server", { projectId, input }),
  removeProjectMcpServer: (projectId: string, name: string) =>
    invoke<string>("remove_project_mcp_server", { projectId, name }),
  toggleProjectMcpjsonServer: (
    projectId: string,
    serverName: string,
    enabled: boolean,
    scope: "shared" | "local"
  ) =>
    invoke<string>("toggle_project_mcpjson_server", {
      projectId,
      serverName,
      enabled,
      scope,
    }),
  enableDormantMcpsForProject: (
    projectId: string,
    names: string[],
    scope: "shared" | "local"
  ) =>
    invoke<string>("enable_dormant_mcps_for_project", {
      projectId,
      names,
      scope,
    }),
  removeLocalProjectMcps: (projectId: string, names: string[]) =>
    invoke<string>("remove_local_project_mcps", { projectId, names }),
  setProjectPluginEnabled: (
    projectId: string,
    pluginId: string,
    enabled: boolean,
    scope: "shared" | "local"
  ) =>
    invoke<string>("set_project_plugin_enabled", {
      projectId,
      pluginId,
      enabled,
      scope,
    }),
  clearProjectPluginOverride: (projectId: string, pluginId: string) =>
    invoke<string>("clear_project_plugin_override", { projectId, pluginId }),
  updateProjectBehaviorSettings: (
    projectId: string,
    input: {
      scope: "shared" | "local";
      defaultMode?: string | null;
      model?: string | null;
      outputStyle?: string | null;
      allowRules?: string[];
      denyRules?: string[];
    }
  ) =>
    invoke<string>("update_project_behavior_settings", { projectId, input }),
  importGlobalItem: (
    projectId: string,
    kind: "skill" | "command" | "agent" | "workflow",
    itemName: string
  ) => invoke<string>("import_global_item", { projectId, kind, itemName }),
  removeProjectItem: (
    projectId: string,
    kind: "skill" | "command" | "agent" | "workflow",
    itemName: string
  ) => invoke<string>("remove_project_item", { projectId, kind, itemName }),
  setProjectSkillOverrides: (
    projectId: string,
    updates: { skillName: string; mode: string | null }[],
    scope: "shared" | "local"
  ) => invoke<string>("set_project_skill_overrides", { projectId, updates, scope }),
  clearProjectSkillOverride: (projectId: string, skillName: string) =>
    invoke<string>("clear_project_skill_override", { projectId, skillName }),
  setSkillCustomTags: (skillName: string, tags: string[]) =>
    invoke<string[]>("set_skill_custom_tags", { skillName, tags }),

  // AI Config Workbench v2: Local Marketplace & Single-Project Plugin Install
  listMarketplacePlugins: (projectId: string) =>
    invoke<MarketplacePluginItem[]>("list_marketplace_plugins", {
      projectId,
    }),
  installProjectPlugin: (
    projectId: string,
    pluginId: string,
    scope: "shared" | "local",
    acceptCommandSha256?: string | null
  ) =>
    invoke<PluginInstallResult>("install_project_plugin", {
      projectId,
      pluginId,
      scope,
      acceptCommandSha256: acceptCommandSha256 ?? null,
    }),
  addPluginMarketplace: (source: string) =>
    invoke<string>("add_plugin_marketplace", { source }),
  updatePluginMarketplaces: () =>
    invoke<string>("update_plugin_marketplaces"),
  updateProjectPlugin: (projectId: string, pluginId: string) =>
    invoke<string>("update_project_plugin", { projectId, pluginId }),
  uninstallProjectPlugin: (
    projectId: string,
    pluginId: string,
    scope: "shared" | "local"
  ) =>
    invoke<string>("uninstall_project_plugin", { projectId, pluginId, scope }),
  readAiMarkdownPreview: (fullPath: string) =>
    invoke<string>("read_ai_markdown_preview", { fullPath }),
  listGlobalAiPresets: () =>
    invoke<AiConfigPreset[]>("list_global_ai_presets"),
  batchApplyAiPreset: (
    projectIds: string[],
    presetId: string,
    writeScope: "shared" | "local",
    alignMode: "merge" | "align"
  ) =>
    invoke<BatchActionReport>("batch_apply_ai_preset", {
      projectIds,
      presetId,
      writeScope,
      alignMode,
    }),

  // AI Config Workbench v2: External Local Skill Vaults
  listExternalLocalSkills: (projectId: string) =>
    invoke<ExternalLocalSkillItem[]>("list_external_local_skills", {
      projectId,
    }),
  enableExternalSkillForProject: (
    projectId: string,
    sourceDir: string,
    skillDirName: string | null,
    writeScope: "shared" | "local"
  ) =>
    invoke<string>("enable_external_skill_for_project", {
      projectId,
      sourceDir,
      skillDirName,
      writeScope,
    }),
  syncProjectSkillFromSource: (projectId: string, skillDirName: string) =>
    invoke<string>("sync_project_skill_from_source", {
      projectId,
      skillDirName,
    }),

  // AI Config Workbench v2: Online Skill Search (`skills.sh`) & Isolated Install
  searchOnlineSkills: (query: string) =>
    invoke<OnlineSkillItem[]>("search_online_skills", { query }),
  installOnlineSkillToProject: (
    projectId: string,
    packageSpec: string,
    skillNameHint: string | null,
    writeScope: "shared" | "local"
  ) =>
    invoke<string>("install_online_skill_to_project", {
      projectId,
      packageSpec,
      skillNameHint,
      writeScope,
    }),

  // AI Config Workbench v2: AI Config Presets
  listAiPresets: (projectId: string) =>
    invoke<AiConfigPreset[]>("list_ai_presets", { projectId }),
  saveAiPreset: (input: {
    id?: string | null;
    name: string;
    description: string;
    payload: AiPresetPayload;
  }) => invoke<AiConfigPreset>("save_ai_preset", { input }),
  deleteAiPreset: (presetId: string) =>
    invoke<void>("delete_ai_preset", { presetId }),
  previewApplyAiPreset: (
    projectId: string,
    presetId: string,
    writeScope: "shared" | "local",
    alignMode: "merge" | "align"
  ) =>
    invoke<PresetApplyPreview>("preview_apply_ai_preset", {
      projectId,
      presetId,
      writeScope,
      alignMode,
    }),
  applyAiPreset: (
    projectId: string,
    presetId: string,
    writeScope: "shared" | "local",
    alignMode: "merge" | "align"
  ) =>
    invoke<string>("apply_ai_preset", {
      projectId,
      presetId,
      writeScope,
      alignMode,
    }),
  createProjectAgent: (
    projectId: string,
    name: string,
    template: "implement" | "reviewer",
    description?: string | null
  ) =>
    invoke<string>("create_project_agent", {
      projectId,
      name,
      template,
      description: description ?? null,
    }),
  createProjectWorkflow: (
    projectId: string,
    name: string,
    template: "pipeline" | "blank",
    description?: string | null
  ) =>
    invoke<string>("create_project_workflow", {
      projectId,
      name,
      template,
      description: description ?? null,
    }),
  createProjectRule: (
    projectId: string,
    name: string,
    pathsFilter?: string | null,
    description?: string | null
  ) =>
    invoke<string>("create_project_rule", {
      projectId,
      name,
      pathsFilter: pathsFilter ?? null,
      description: description ?? null,
    }),
  createProjectLocalMd: (projectId: string) =>
    invoke<string>("create_project_local_md", { projectId }),
  removeProjectRule: (projectId: string, relativePath: string) =>
    invoke<string>("remove_project_rule", { projectId, relativePath }),
  getProjectDocsAndMemory: (projectId: string) =>
    invoke<ProjectDocsAndMemory>("get_project_docs_and_memory", { projectId }),
  readMemoryFile: (fullPath: string) =>
    invoke<string>("read_memory_file", { fullPath }),

  // Settings & backup
  getSettings: () => invoke<AppSettings>("get_settings"),
  saveSettings: (settings: AppSettings) =>
    invoke<AppSettings>("save_settings", { settings }),
  getAutostartStatus: () => invoke<AutostartStatus>("get_autostart_status"),
  repairAutostart: (silentLaunch: boolean) =>
    invoke<AutostartStatus>("repair_autostart", { silentLaunch }),
  listBackupSnapshots: () => invoke<BackupSnapshot[]>("list_backup_snapshots"),
  createBackupSnapshot: () => invoke<BackupSnapshot>("create_backup_snapshot"),
  restoreBackupSnapshot: (filename: string) => invoke<BackupSnapshot>("restore_backup_snapshot", { filename }),
  exportBackupToFile: (filePath: string) =>
    invoke<string>("export_backup_to_file", { filePath }),
  importBackupFromFile: (filePath: string) =>
    invoke<void>("import_backup_from_file", { filePath }),

  // Git workflow, GitHub visibility & Period report
  getGitWorkflow: (projectId: string) =>
    invoke<GitWorkflowSnapshot>("get_git_workflow", { projectId }),
  gitCommitChanges: (
    projectId: string,
    files: string[],
    message: string,
    pushAfter: boolean
  ) =>
    invoke<[string, ProjectView]>("git_commit_changes", {
      projectId,
      files,
      message,
      pushAfter,
    }),
  gitCreateBranch: (projectId: string, branchName: string) =>
    invoke<[string, ProjectView]>("git_create_branch", {
      projectId,
      branchName,
    }),
  gitSwitchBranch: (projectId: string, branchName: string) =>
    invoke<[string, ProjectView]>("git_switch_branch", {
      projectId,
      branchName,
    }),
  gitMergeBranch: (projectId: string, sourceBranch: string, noFf: boolean) =>
    invoke<[GitMergeResult, ProjectView]>("git_merge_branch", {
      projectId,
      sourceBranch,
      noFf,
    }),
  gitAbortMerge: (projectId: string) =>
    invoke<[string, ProjectView]>("git_abort_merge", { projectId }),
  gitPullRebase: (projectId: string) =>
    invoke<[string, ProjectView]>("git_pull_rebase", { projectId }),
  gitStashPush: (projectId: string, message: string | null) =>
    invoke<[string, ProjectView]>("git_stash_push", { projectId, message }),
  gitStashPop: (projectId: string, stashRef: string | null) =>
    invoke<[string, ProjectView]>("git_stash_pop", { projectId, stashRef }),
  gitStashDrop: (projectId: string, stashRef: string) =>
    invoke<string>("git_stash_drop", { projectId, stashRef }),
  getGithubRepoVisibility: (projectId: string) =>
    invoke<GithubRepoVisibilityInfo>("get_github_repo_visibility", {
      projectId,
    }),
  setGithubRepoVisibility: (projectId: string, isPrivate: boolean) =>
    invoke<GithubRepoVisibilityInfo>("set_github_repo_visibility", {
      projectId,
      isPrivate,
    }),
  generatePeriodReport: (
    days: number,
    range?: { startDate?: string | null; endDate?: string | null }
  ) =>
    invoke<PeriodReport>("generate_period_report", {
      days,
      startDate: range?.startDate ?? null,
      endDate: range?.endDate ?? null,
    }),
  getTokenUsageOverview: (days = 84) =>
    invoke<TokenUsageOverview>("get_token_usage_overview", { days }),
  getTokenUsageRange: (startDate: string, endDate: string) =>
    invoke<TokenRangeOverview>("get_token_usage_range", { startDate, endDate }),
  getTokenUsageSeries: (query: TokenUsageSeriesQuery) =>
    invoke<TokenUsageSeriesOverview>("get_token_usage_series", { query }),
  getTokenSessionLeaderboard: (
    days = 14,
    limit = 20,
    range?: { startDate?: string | null; endDate?: string | null }
  ) =>
    invoke<TokenSessionLeaderboard>("get_token_session_leaderboard", {
      days,
      limit,
      startDate: range?.startDate ?? null,
      endDate: range?.endDate ?? null,
    }),
  getTokenCacheStats: () => invoke<TokenCacheStats>("get_token_cache_stats"),
  clearTokenUsageCache: () => invoke<number>("clear_token_usage_cache"),
  openAppDataDir: () => invoke<void>("open_app_data_dir"),
  writeTextFile: (filePath: string, content: string) =>
    invoke<string>("write_text_file", { filePath, content }),

  // Agent View Stealth
  getAgentStealthOverview: () =>
    invoke<AgentStealthOverview>("get_agent_stealth_overview"),
  markAgentSessionsRead: (ids: string[]) =>
    invoke<AgentStealthOverview>("mark_agent_sessions_read", { ids }),
  markAllAgentSessionsRead: () =>
    invoke<AgentStealthOverview>("mark_all_agent_sessions_read"),
  updateAgentStealthConfig: (input: {
    pinOnRestore?: boolean;
    autoHideEnabled?: boolean;
    autoHideHours?: number;
    autoHideSkipPinned?: boolean;
    autoHideSkipLive?: boolean;
    autoHideKeepPerProject?: number;
    autoHideProtectedStages?: LifecycleStage[];
    autoHideStagePolicy?: "keep_recent" | "skip_all";
    autoHibernateEnabled?: boolean;
    autoHibernateMinutes?: number;
    protectedSessionIds?: string[];
    protectedProjectPaths?: string[];
  }) => invoke<AgentStealthOverview>("update_agent_stealth_config", { input }),
  hideAgentSessions: (ids: string[], forceWorking: boolean) =>
    invoke<StealthActionReport>("hide_agent_sessions", { ids, forceWorking }),
  restoreAgentSessions: (ids: string[], pinAfter?: boolean | null) =>
    invoke<StealthActionReport>("restore_agent_sessions", {
      ids,
      pinAfter: pinAfter ?? null,
    }),
  hideProjectAgentSessions: (projectPath: string, forceWorking: boolean) =>
    invoke<StealthActionReport>("hide_project_agent_sessions", {
      projectPath,
      forceWorking,
    }),
  restoreProjectAgentSessions: (
    projectPath: string,
    pinAfter?: boolean | null
  ) =>
    invoke<StealthActionReport>("restore_project_agent_sessions", {
      projectPath,
      pinAfter: pinAfter ?? null,
    }),
  batchHideProjectAgentSessions: (
    projectPaths: string[],
    forceWorking: boolean
  ) =>
    invoke<StealthActionReport>("batch_hide_project_agent_sessions", {
      projectPaths,
      forceWorking,
    }),
  batchRestoreProjectAgentSessions: (
    projectPaths: string[],
    pinAfter?: boolean | null
  ) =>
    invoke<StealthActionReport>("batch_restore_project_agent_sessions", {
      projectPaths,
      pinAfter: pinAfter ?? null,
    }),
  batchAddProtectedProjects: (projectPaths: string[]) =>
    invoke<[number, AgentStealthOverview]>("batch_add_protected_projects", {
      projectPaths,
    }),
  setAgentSessionPins: (ids: string[], pinned: boolean) =>
    invoke<number>("set_agent_session_pins", { ids, pinned }),
  unpinStoppedAgentSessions: () =>
    invoke<number>("unpin_stopped_agent_sessions"),
  pruneOrphanAgentPins: () =>
    invoke<number>("prune_orphan_agent_pins"),
  setAgentSessionProtection: (ids: string[], protect: boolean) =>
    invoke<AgentStealthOverview>("set_agent_session_protection", { ids, protect }),
  toggleGlobalAgentStealth: () =>
    invoke<StealthActionReport>("toggle_global_agent_stealth"),
  previewSmartHideStaleAgentSessions: (
    olderThanHours: number,
    skipPinned: boolean,
    skipLive = true,
    keepPerProject = 1
  ) =>
    invoke<AgentSessionEntry[]>("preview_smart_hide_stale_sessions", {
      olderThanHours,
      skipPinned,
      skipLive,
      keepPerProject,
    }),
  smartHideStaleAgentSessions: (
    olderThanHours: number,
    skipPinned: boolean,
    skipLive = true,
    keepPerProject = 1
  ) =>
    invoke<StealthActionReport>("smart_hide_stale_agent_sessions", {
      olderThanHours,
      skipPinned,
      skipLive,
      keepPerProject,
    }),
  setAgentSessionNote: (id: string, note: string) =>
    invoke<AgentStealthOverview>("set_agent_session_note", { id, note }),
  pruneHiddenAgentVault: (olderThanDays: number) =>
    invoke<[number, AgentStealthOverview]>("prune_hidden_agent_vault", {
      olderThanDays,
    }),
  listDeletedAgentSessions: (days?: number | null, projectPath?: string | null) =>
    invoke<RecoverableAgentSession[]>("list_deleted_agent_sessions", {
      days: days ?? null,
      projectPath: projectPath ?? null,
    }),
  restoreDeletedAgentSessions: (jsonlPaths: string[], pin: boolean) =>
    invoke<RestoreDeletedReport>("restore_deleted_agent_sessions", {
      jsonlPaths,
      pin,
    }),
  inspectJobsTmpCache: () => invoke<JobsTmpStats>("inspect_jobs_tmp_cache"),
  cleanJobsTmpCache: () => invoke<CleanTmpReport>("clean_jobs_tmp_cache"),
  hibernateIdleAgentSessions: (minIdleMinutes = 0) =>
    invoke<HibernateReport>("hibernate_idle_agent_sessions", { minIdleMinutes }),
  hibernateProjectIdleAgentSessions: (projectPath: string) =>
    invoke<HibernateReport>("hibernate_project_idle_agent_sessions", {
      projectPath,
    }),
  hibernateAgentSession: (jobId: string) =>
    invoke<HibernateReport>("hibernate_agent_session", { jobId }),
  cancelSessionSearch: (searchScope: SearchScope) =>
    invoke<void>("cancel_session_search", { searchScope }),
  searchClaudeSessions: (
    query: string,
    limit?: number,
    fullHistory?: boolean,
    engineFilter?: "claude" | "codex" | "agy" | "claude+agy" | null,
    options?: SearchOptions
  ) =>
    invoke<SessionSearchResponse>("search_claude_sessions", {
      ...options,
      query,
      limit: limit ?? 18,
      fullHistory: fullHistory ?? false,
      engineFilter: engineFilter ?? null,
    }),
  rebuildSessionSearchIndex: (fullHistory: boolean) =>
    invoke<SessionIndexStats>("rebuild_session_search_index", { fullHistory }),
  scanSkillSecurity: (targetPath: string) =>
    invoke<SkillSecurityReport>("scan_skill_security", { targetPath }),
  openClaudeResumeTerminal: (projectPath: string, sessionId: string) =>
    invoke<void>("open_claude_resume_terminal", { projectPath, sessionId }),
  openClaudeAttachTerminal: (
    projectPath: string,
    jobId: string,
    sessionId?: string | null
  ) =>
    invoke<void>("open_claude_attach_terminal", {
      projectPath,
      jobId,
      sessionId: sessionId ?? null,
    }),
  openClaudeSessionSmart: (
    projectPath: string,
    sessionId: string,
    jobId?: string | null
  ) =>
    invoke<"attached" | "restored_and_attached" | "resumed">(
      "open_claude_session_smart",
      {
        projectPath,
        sessionId,
        jobId: jobId ?? null,
      }
    ),
  openClaudeResumePickerTerminal: (projectPath: string) =>
    invoke<void>("open_claude_resume_picker_terminal", { projectPath }),
  openClaudeWithPromptTerminal: (projectPath: string, prompt: string) =>
    invoke<void>("open_claude_with_prompt_terminal", { projectPath, prompt }),
  launchClaudeBackgroundTask: (
    projectPath: string,
    prompt: string,
    useWorktree: boolean,
    name?: string | null
  ) =>
    invoke<string>("launch_claude_background_task", {
      projectPath,
      prompt,
      useWorktree,
      name: name ?? null,
    }),
  toggleMainWindow: () => invoke<void>("toggle_main_window_cmd"),
  isMainWindowVisible: () => invoke<boolean>("is_main_window_visible"),
  getSpotlightShortcutStatus: () =>
    invoke<SpotlightShortcutStatus>("get_spotlight_shortcut_status"),
  openSpotlightWindow: (initialQuery?: string | null) =>
    invoke<void>("open_spotlight_window", {
      initialQuery: initialQuery ?? null,
    }),
  hideSpotlightWindow: () => invoke<void>("hide_spotlight_window"),
  spotlightDispatchMainAction: (payload: Record<string, unknown>) =>
    invoke<void>("spotlight_dispatch_main_action", { payload }),
  snapAndSaveFloatingBallPos: () =>
    invoke<string>("snap_and_save_floating_ball_pos"),
  beginFloatingBallDrag: () => invoke<void>("begin_floating_ball_drag"),
  moveFloatingBallBy: (dxPx: number, dyPx: number) =>
    invoke<void>("move_floating_ball_by", { dxPx, dyPx }),
  endFloatingBallDrag: () => invoke<string>("end_floating_ball_drag"),
  setFloatingBallExpanded: (
    expanded: boolean,
    extraRows?: number,
    extraHeightPx?: number
  ) =>
    invoke<string>("set_floating_ball_expanded", {
      expanded,
      extraRows: extraRows ?? 0,
      extraHeightPx: extraHeightPx ?? 0,
    }),
  sendDesktopNotification: (title: string, body: string) =>
    invoke<void>("send_desktop_notification", { title, body }),
  getFloatingBallEdge: () => invoke<string>("get_floating_ball_edge"),
  floatingBallQuickCapture: () => invoke<void>("floating_ball_quick_capture"),
  floatingBallToggleStealth: () => invoke<void>("floating_ball_toggle_stealth"),
  showFloatingBallMenu: () => invoke<void>("show_floating_ball_menu"),
  getFloatingBallDisplayMode: () =>
    invoke<FloatingBallDisplayMode>("get_floating_ball_display_mode"),
  setFloatingBallDisplayMode: (mode: FloatingBallDisplayMode) =>
    invoke<FloatingBallDisplayMode>("set_floating_ball_display_mode", { mode }),
  getFloatingBallTheme: () =>
    invoke<FloatingBallThemeMode>("get_floating_ball_theme"),
  setFloatingBallTheme: (theme: FloatingBallThemeMode) =>
    invoke<FloatingBallThemeMode>("set_floating_ball_theme", { theme }),
  getFloatingBallTwoLine: () =>
    invoke<boolean>("get_floating_ball_two_line"),
  setFloatingBallTwoLine: (enabled: boolean) =>
    invoke<boolean>("set_floating_ball_two_line", { enabled }),
  getFloatingBallMaxItems: () =>
    invoke<number>("get_floating_ball_max_items"),
  setFloatingBallMaxItems: (maxItems: number) =>
    invoke<number>("set_floating_ball_max_items", { maxItems }),
  extractSessionSummary: (sessionId?: string | null, jobId?: string | null) =>
    invoke<SessionSummaryExtract>("extract_session_summary", {
      sessionId: sessionId ?? null,
      jobId: jobId ?? null,
    }),
  getClaudeTrustOverview: () =>
    invoke<ClaudeTrustOverview>("get_claude_trust_overview"),
  trustClaudeDirectories: (paths: string[]) =>
    invoke<ClaudeTrustFixReport>("trust_claude_directories", { paths }),
  trustAllManagedClaudeDirectories: (extraExternalPaths?: string[]) =>
    invoke<ClaudeTrustFixReport>("trust_all_managed_claude_directories", {
      extraExternalPaths: extraExternalPaths ?? null,
    }),

  // Antigravity CLI (agy) dual-engine APIs
  getAgyCliStatus: () => invoke<AgyCliStatus>("get_agy_cli_status"),
  openAgyInitTerminal: (projectPath: string) =>
    invoke<void>("open_agy_init_terminal", { projectPath }),
  openAgyContinueTerminal: (projectPath: string) =>
    invoke<void>("open_agy_continue_terminal", { projectPath }),
  openAgyResumeTerminal: (projectPath: string, conversationId: string) =>
    invoke<void>("open_agy_resume_terminal", { projectPath, conversationId }),
  openAgyWithPromptTerminal: (projectPath: string, prompt: string) =>
    invoke<void>("open_agy_with_prompt_terminal", { projectPath, prompt }),
  openAgyLoginTerminal: () => invoke<void>("open_agy_login_terminal"),
  launchAgyBackgroundTask: (
    projectPath: string,
    prompt: string,
    conversationId?: string | null
  ) =>
    invoke<string>("launch_agy_background_task", {
      projectPath,
      prompt,
      conversationId: conversationId ?? null,
    }),
  getAgyTrustOverview: () => invoke<AgyTrustOverview>("get_agy_trust_overview"),
  trustAgyDirectories: (paths: string[]) =>
    invoke<ClaudeTrustFixReport>("trust_agy_directories", { paths }),
  trustAllManagedAgyDirectories: (extraExternalPaths?: string[]) =>
    invoke<ClaudeTrustFixReport>("trust_all_managed_agy_directories", {
      extraExternalPaths: extraExternalPaths ?? null,
    }),
  listAgySessions: () => invoke<AgySessionEntry[]>("list_agy_sessions_cmd"),
  setAgySessionPin: (conversationId: string, pinned: boolean) =>
    invoke<void>("set_agy_session_pin", { conversationId, pinned }),
  setAgySessionNote: (conversationId: string, note: string) =>
    invoke<void>("set_agy_session_note", { conversationId, note }),
  compactAgyConversation: (conversationId: string) =>
    invoke<string>("compact_agy_conversation", { conversationId }),
  cleanAgyConversations: (conversationIds: string[]) =>
    invoke<string>("clean_agy_conversations", { conversationIds }),
  getProjectAgyProfile: (projectPath: string) =>
    invoke<ProjectAgyProfile>("get_project_agy_profile", { projectPath }),
  createAgyRuleFile: (
    projectPath: string,
    target: "gemini_md" | "gemini_md_link_claude" | "agents_md" | "rule",
    name?: string | null,
    content?: string | null
  ) =>
    invoke<string>("create_agy_rule_file", {
      projectPath,
      target,
      name: name ?? null,
      content: content ?? null,
    }),
  removeAgyRuleFile: (projectPath: string, fullPath: string) =>
    invoke<void>("remove_agy_rule_file", { projectPath, fullPath }),
  importSkillToAgyProject: (projectPath: string, sourcePath: string) =>
    invoke<string>("import_skill_to_agy_project", { projectPath, sourcePath }),
  removeAgyProjectSkill: (projectPath: string, skillDirName: string) =>
    invoke<void>("remove_agy_project_skill", { projectPath, skillDirName }),
  upsertAgyMcpServer: (
    projectPath: string,
    scope: "project" | "global",
    name: string,
    configJson: Record<string, unknown>
  ) =>
    invoke<void>("upsert_agy_mcp_server", {
      projectPath,
      scope,
      name,
      configJson,
    }),
  removeAgyMcpServer: (
    projectPath: string,
    scope: "project" | "global",
    name: string
  ) => invoke<void>("remove_agy_mcp_server", { projectPath, scope, name }),
  toggleAgyMcpServer: (
    projectPath: string,
    scope: "project" | "global",
    name: string,
    enabled: boolean
  ) =>
    invoke<void>("toggle_agy_mcp_server", {
      projectPath,
      scope,
      name,
      enabled,
    }),
  syncClaudeSkillsToAgy: (projectPath: string) =>
    invoke<AgySyncReport>("sync_claude_skills_to_agy", { projectPath }),
  syncClaudeMcpsToAgy: (projectPath: string, scope: "project" | "global") =>
    invoke<AgySyncReport>("sync_claude_mcps_to_agy", { projectPath, scope }),
  migrateLegacyAgyProjectMcps: (projectPath: string) =>
    invoke<AgySyncReport>("migrate_legacy_agy_project_mcps", { projectPath }),
  syncSelectedClaudeMcpsToAgy: (
    projectPath: string,
    targetScope: "project" | "global",
    selections: AgyMcpSyncSelection[],
    overwriteExisting = false
  ) =>
    invoke<AgySyncReport>("sync_selected_claude_mcps_to_agy", {
      projectPath,
      targetScope,
      selections,
      overwriteExisting,
    }),
  toggleAgyGlobalSkillExclude: (dirName: string, excludeIt: boolean) =>
    invoke<string>("toggle_agy_global_skill_exclude", { dirName, excludeIt }),
  addAgySkillsManifestEntry: (
    projectPath: string,
    scope: "project" | "global",
    dirPath: string
  ) =>
    invoke<string>("add_agy_skills_manifest_entry", {
      projectPath,
      scope,
      dirPath,
    }),
  removeAgySkillsManifestEntry: (
    projectPath: string,
    scope: "project" | "global",
    dirPath: string
  ) =>
    invoke<void>("remove_agy_skills_manifest_entry", {
      projectPath,
      scope,
      dirPath,
    }),
  toggleAgyPluginConfig: (pluginName: string, enabled: boolean) =>
    invoke<string>("toggle_agy_plugin_config", { pluginName, enabled }),
  toggleAgyHook: (
    projectPath: string,
    scope: "project" | "global",
    hookName: string,
    enabled: boolean
  ) =>
    invoke<void>("toggle_agy_hook", {
      projectPath,
      scope,
      hookName,
      enabled,
    }),
  createAgyHookTemplate: (
    projectPath: string,
    scope: "project" | "global",
    hookName: string,
    template: "post_edit_lint" | "pre_cmd_guard" | "session_context" | "stop_check"
  ) =>
    invoke<string>("create_agy_hook_template", {
      projectPath,
      scope,
      hookName,
      template,
    }),
  removeAgyHook: (
    projectPath: string,
    scope: "project" | "global",
    hookName: string
  ) =>
    invoke<void>("remove_agy_hook", {
      projectPath,
      scope,
      hookName,
    }),
  enableCcSwitchMcpsForAgy: (
    projectPath: string,
    targetScope: "project" | "global",
    names: string[]
  ) =>
    invoke<AgySyncReport>("enable_cc_switch_mcps_for_agy", {
      projectPath,
      targetScope,
      names,
    }),
  listAgyExternalLocalSkills: (projectPath: string) =>
    invoke<ExternalLocalSkillItem[]>("list_agy_external_local_skills", {
      projectPath,
    }),
  listCcSwitchCuratedSkills: (
    query?: string | null,
    repoFilter?: string | null,
    limit?: number
  ) =>
    invoke<CuratedSkillItem[]>("list_cc_switch_curated_skills", {
      query: query ?? null,
      repoFilter: repoFilter ?? null,
      limit: limit ?? 150,
    }),
  installLocalSkillForAgy: (
    projectPath: string,
    sourceDir: string,
    targetScope: "project" | "global",
    gitExclude = true
  ) =>
    invoke<string>("install_local_skill_for_agy", {
      projectPath,
      sourceDir,
      targetScope,
      gitExclude,
    }),
  installOnlineSkillForAgy: (
    projectPath: string,
    packageSpec: string,
    skillNameHint: string | null,
    targetScope: "project" | "global",
    gitExclude = true
  ) =>
    invoke<string>("install_online_skill_for_agy", {
      projectPath,
      packageSpec,
      skillNameHint,
      targetScope,
      gitExclude,
    }),
  listAgyMarketplacePlugins: () =>
    invoke<AgyMarketplacePluginItem[]>("list_agy_marketplace_plugins"),
  installAgyMarketplacePlugin: (marketplace: string, pluginName: string) =>
    invoke<string>("install_agy_marketplace_plugin", {
      marketplace,
      pluginName,
    }),
  runAgyPluginAction: (
    action: "import_claude" | "enable" | "disable" | "uninstall" | "install",
    target?: string | null
  ) =>
    invoke<string>("run_agy_plugin_action", {
      action,
      target: target ?? null,
    }),
  getAgyUsage: () => invoke<AgyUsageReport>("get_agy_usage"),

  // T3 Code Third Execution Engine APIs
  getT3CliStatus: () => invoke<T3CliStatus>("get_t3_cli_status"),
  openT3Project: (projectPath: string, title?: string | null) =>
    invoke<void>("open_t3_project", { projectPath, title: title ?? null }),
  syncT3ProjectRegistration: (projectPath: string, title?: string | null) =>
    invoke<string>("sync_t3_project_registration", {
      projectPath,
      title: title ?? null,
    }),
  listT3ProjectThreads: (projectPath: string) =>
    invoke<T3ThreadItem[]>("list_t3_project_threads", { projectPath }),
  startT3Thread: (
    projectPath: string,
    prompt: string,
    title?: string | null,
    worktreeBase?: string | null
  ) =>
    invoke<T3ThreadLaunchReport>("start_t3_thread", {
      projectPath,
      prompt,
      title: title ?? null,
      worktreeBase: worktreeBase ?? null,
    }),

  // T3 Code Batch Management APIs
  getT3EnvironmentStatus: (homeOverride?: string | null) =>
    invoke<T3EnvironmentStatus>("get_t3_environment_status", {
      homeOverride: homeOverride ?? null,
    }),
  getT3Overview: (homeOverride?: string | null) =>
    invoke<T3Overview>("get_t3_overview", {
      homeOverride: homeOverride ?? null,
    }),
  launchT3App: (homeOverride?: string | null, projectPath?: string | null) =>
    invoke<string>("launch_t3_app", {
      homeOverride: homeOverride ?? null,
      projectPath: projectPath ?? null,
    }),
  cancelT3BatchOperation: () => invoke<void>("cancel_t3_batch_operation"),
  runT3ThreadBatch: (req: T3ThreadBatchRequest) =>
    invoke<T3BatchActionReport>("run_t3_thread_batch", { req }),
  runT3BatchStartThreads: (req: T3BatchStartThreadsRequest) =>
    invoke<T3BatchActionReport>("run_t3_batch_start_threads", { req }),
  runT3ProjectBatch: (req: T3ProjectBatchRequest) =>
    invoke<T3BatchActionReport>("run_t3_project_batch", { req }),
  runT3ImportProjects: (req: T3ImportProjectsRequest) =>
    invoke<T3BatchActionReport>("run_t3_import_projects", { req }),
  scanT3Worktrees: (homeOverride?: string | null) =>
    invoke<T3WorktreeScanReport>("scan_t3_worktrees", {
      homeOverride: homeOverride ?? null,
    }),
  cleanT3Worktrees: (req: T3WorktreeCleanRequest) =>
    invoke<T3BatchActionReport>("clean_t3_worktrees", { req }),
  scanExternalSessionsForT3: (homeOverride?: string | null) =>
    invoke<ExternalSessionItem[]>("scan_external_sessions_for_t3", {
      homeOverride: homeOverride ?? null,
    }),
  planT3SessionMigration: (req: T3MigrationPlanRequest) =>
    invoke<T3MigrationPlanItem[]>("plan_t3_session_migration", { req }),
  executeT3SessionMigration: (req: T3MigrationExecuteRequest) =>
    invoke<T3BatchActionReport>("execute_t3_session_migration", { req }),
  getT3ThreadPreview: (
    threadId: string,
    homeOverride?: string | null,
    limit?: number
  ) =>
    invoke<T3ThreadPreview>("get_t3_thread_preview", {
      homeOverride: homeOverride ?? null,
      threadId,
      limit: limit ?? 14,
    }),
  scanT3NativeImportCandidates: (homeOverride?: string | null) =>
    invoke<T3NativeImportCandidate[]>("scan_t3_native_import_candidates", {
      homeOverride: homeOverride ?? null,
    }),
  runT3NativeProjectImport: (req: T3NativeImportRequest) =>
    invoke<T3BatchActionReport>("run_t3_native_project_import", { req }),
  searchT3Messages: <O extends SearchOptions | undefined = undefined>(
    query: string,
    projectId?: string | null,
    limit?: number,
    homeOverride?: string | null,
    options?: O
  ) =>
    invoke<O extends undefined ? T3MessageSearchHit[] : T3SearchResponse>("search_t3_messages", {
      ...(options && { deepBody: false, ...options }),
      homeOverride: homeOverride ?? null,
      query,
      projectId: projectId ?? null,
      limit: limit ?? 30,
    }),
  exportT3ThreadsMarkdown: (req: T3ExportMarkdownRequest) =>
    invoke<T3ExportMarkdownReport>("export_t3_threads_markdown", { req }),
  extractT3ThreadSummary: (threadId: string, homeOverride?: string | null) =>
    invoke<SessionSummaryExtract>("extract_t3_thread_summary", {
      homeOverride: homeOverride ?? null,
      threadId,
    }),
  getT3ContextAlertWatermarks: () =>
    invoke<Record<string, number>>("get_t3_context_alert_watermarks"),
  saveT3ContextAlertWatermarks: (watermarks: Record<string, number>) =>
    invoke<void>("save_t3_context_alert_watermarks", { watermarks }),
  getT3FloatingBallSnapshot: (homeOverride?: string | null) =>
    invoke<T3FloatingBallSnapshot>("get_t3_floating_ball_snapshot", {
      homeOverride: homeOverride ?? null,
    }),
  focusT3AppWindow: (
    homeOverride?: string | null,
    projectPath?: string | null,
    threadId?: string | null
  ) =>
    invoke<string>("focus_t3_app_window", {
      homeOverride: homeOverride ?? null,
      projectPath: projectPath ?? null,
      threadId: threadId ?? null,
    }),
  floatingBallOpenT3ThreadPreview: (threadId: string) =>
    invoke<void>("floating_ball_open_t3_thread_preview", { threadId }),
  floatingBallOpenSessionProgress: (payload: Record<string, unknown>) =>
    invoke<void>("floating_ball_open_session_progress", { payload }),
  getFloatingBallShowT3: () => invoke<boolean>("get_floating_ball_show_t3"),
  setFloatingBallShowT3: (enabled: boolean) =>
    invoke<boolean>("set_floating_ball_show_t3", { enabled }),
  listT3ProjectActivityMap: (homeOverride?: string | null) =>
    invoke<Record<string, T3ProjectActivitySummary>>(
      "list_t3_project_activity_map",
      { homeOverride: homeOverride ?? null }
    ),
  listUnmanagedT3Projects: (homeOverride?: string | null) =>
    invoke<UnmanagedT3ProjectCandidate[]>("list_unmanaged_t3_projects", {
      homeOverride: homeOverride ?? null,
    }),
  adoptT3ProjectsAsActive: (paths: string[]) =>
    invoke<BatchActionReport>("adopt_t3_projects_as_active", { paths }),
  syncProjectToSessions: (
    projectId: string,
    homeOverride?: string | null,
    restoreClaudeOnActive?: boolean
  ) =>
    invoke<SessionLinkageSyncReport>("sync_project_to_sessions", {
      projectId,
      homeOverride: homeOverride ?? null,
      restoreClaudeOnActive: restoreClaudeOnActive ?? false,
    }),
  syncProjectsBatchToSessions: (
    projectIds: string[],
    homeOverride?: string | null,
    restoreClaudeOnActive?: boolean
  ) =>
    invoke<SessionLinkageSyncReport>("sync_projects_batch_to_sessions", {
      projectIds,
      homeOverride: homeOverride ?? null,
      restoreClaudeOnActive: restoreClaudeOnActive ?? false,
    }),
  syncAllProjectsToSessions: (homeOverride?: string | null) =>
    invoke<SessionLinkageSyncReport>("sync_all_projects_to_sessions", {
      homeOverride: homeOverride ?? null,
    }),
  pullT3StateToProjects: (homeOverride?: string | null) =>
    invoke<SessionLinkageSyncReport>("pull_t3_state_to_projects", {
      homeOverride: homeOverride ?? null,
    }),
  restoreProjectSessions: (
    projectId: string,
    homeOverride?: string | null
  ) =>
    invoke<SessionLinkageSyncReport>("restore_project_sessions", {
      projectId,
      homeOverride: homeOverride ?? null,
    }),

  // Codex CLI & Config Integration
  getCodexCliStatus: () => invoke<CodexCliStatus>("get_codex_cli_status"),
  openCodexInitTerminal: (path: string) =>
    invoke<void>("open_codex_init_terminal", { path }),
  openCodexContinueTerminal: (path: string) =>
    invoke<void>("open_codex_continue_terminal", { path }),
  openCodexResumeTerminal: (path: string, sessionId: string) =>
    invoke<void>("open_codex_resume_terminal", { path, sessionId }),
  openCodexWithPromptTerminal: (path: string, prompt: string) =>
    invoke<void>("open_codex_with_prompt_terminal", { path, prompt }),
  launchCodexBackgroundTask: (path: string, prompt: string) =>
    invoke<string>("launch_codex_background_task", { path, prompt }),
  openCodexApp: (path?: string | null) =>
    invoke<string>("open_codex_app", { path: path ?? null }),
  listCodexSessions: (includeArchived = false) =>
    invoke<CodexSessionEntry[]>("list_codex_sessions_cmd", {
      includeArchived,
    }),
  archiveCodexSession: (sessionId: string, archive: boolean) =>
    invoke<string>("archive_codex_session_cmd", { sessionId, archive }),
  extractCodexSessionSummary: (
    sessionId: string,
    rolloutPath?: string | null
  ) =>
    invoke<SessionSummaryExtract>("extract_codex_session_summary", {
      sessionId,
      rolloutPath: rolloutPath ?? null,
    }),
  getProjectCodexProfile: (projectPath: string) =>
    invoke<ProjectCodexProfile>("get_project_codex_profile", { projectPath }),
  trustCodexDirectories: (paths: string[]) =>
    invoke<CodexTrustReport>("trust_codex_directories", { paths }),
  getCodexTrustOverview: () =>
    invoke<CodexTrustOverview>("get_codex_trust_overview"),
  trustAllManagedCodexDirectories: () =>
    invoke<CodexTrustReport>("trust_all_managed_codex_directories"),
  updateCodexBehavior: (
    model?: string | null,
    sandboxMode?: string | null,
    approvalPolicy?: string | null
  ) =>
    invoke<string>("update_codex_behavior", {
      model: model ?? null,
      sandboxMode: sandboxMode ?? null,
      approvalPolicy: approvalPolicy ?? null,
    }),
  mcpMonitorStatus: () => invoke<McpMonitorNotice | null>("mcp_monitor_status"),
  probeCodexMcps: () => invoke<McpProbeResult[]>("probe_codex_mcps"),
  codexMcpHealth: (action: McpHealthAction | null = null) =>
    invoke<McpHealthReport>("codex_mcp_health", { action }),

  toggleCodexMcpServer: (name: string, enabled: boolean) =>
    invoke<string>("toggle_codex_mcp_server", { name, enabled }),
  removeCodexMcpServer: (name: string) =>
    invoke<string>("remove_codex_mcp_server", { name }),
  syncSelectedClaudeMcpsToCodex: (
    projectPath: string,
    selections: AgyMcpSyncSelection[]
  ) =>
    invoke<AgySyncReport>("sync_selected_claude_mcps_to_codex", {
      projectPath,
      selections,
    }),
  pickSaveMarkdownFile: async (defaultName: string): Promise<string | null> => {
    const selected = await save({
      title: "导出进展复盘报告 (Markdown)",
      defaultPath: defaultName,
      filters: [{ name: "Markdown 文件", extensions: ["md"] }],
    });
    return selected ?? null;
  },
  pickSaveHtmlFile: async (defaultName: string): Promise<string | null> => {
    const selected = await save({
      title: "导出单文件成果展板 (HTML)",
      defaultPath: defaultName,
      filters: [{ name: "HTML 网页", extensions: ["html"] }],
    });
    return selected ?? null;
  },

  // Native dialogs
  pickDirectory: async (title: string): Promise<string | null> => {
    const selected = await open({ directory: true, multiple: false, title });
    return typeof selected === "string" ? selected : null;
  },
  pickDirectories: async (title: string): Promise<string[]> => {
    const selected = await open({ directory: true, multiple: true, title });
    if (Array.isArray(selected)) return selected;
    if (typeof selected === "string") return [selected];
    return [];
  },
  pickSaveBackupFile: async (): Promise<string | null> => {
    const stamp = new Date().toISOString().slice(0, 10);
    const selected = await save({
      title: "导出 JSON 备份",
      defaultPath: `ai-project-manager-backup-${stamp}.json`,
      filters: [{ name: "JSON 备份", extensions: ["json"] }],
    });
    return selected ?? null;
  },
  pickOpenBackupFile: async (): Promise<string | null> => {
    const selected = await open({
      title: "选择备份 JSON 文件",
      multiple: false,
      filters: [{ name: "JSON 备份", extensions: ["json"] }],
    });
    return typeof selected === "string" ? selected : null;
  },
  getCliToolboxOverview: (probeVersions = false) =>
    invoke<CliToolboxOverview>("get_cli_toolbox_overview", { probeVersions }),
  setProjectCompanionCli: (
    projectId: string,
    companionCli: CompanionCliConfig | null
  ) =>
    invoke<ProjectView>("set_project_companion_cli", {
      projectId,
      companionCli,
    }),
  probeCliHelp: (command: string) =>
    invoke<string>("probe_cli_help", { command }),
  readCliSkillDoc: (skillPath: string) =>
    invoke<string>("read_cli_skill_doc", { skillPath }),
  batchReinstallCompanionClis: (projectIds: string[]) =>
    invoke<string>("batch_reinstall_companion_clis", { projectIds }),
  syncCliSkillToEngines: (skillName: string, targetEngines: string[]) =>
    invoke<SkillSyncReport>("sync_cli_skill_to_engines", {
      skillName,
      targetEngines,
    }),
  inspectCliCommands: (command: string) =>
    invoke<CliCommandTree>("inspect_cli_commands", { command }),
  runCliCommand: (
    command: string,
    args: string[],
    cwd?: string | null,
    timeoutSecs?: number | null
  ) =>
    invoke<CliRunResult>("run_cli_command", {
      command,
      args,
      cwd: cwd ?? null,
      timeoutSecs: timeoutSecs ?? null,
    }),
  getGlobalAiAssetsInventory: () =>
    invoke<GlobalAiAssetsInventory>("get_global_ai_assets_inventory"),
  getCachedAiUpdateRadar: () =>
    invoke<AiUpdateRadarReport | null>("get_cached_ai_update_radar"),
  checkAiAssetUpdates: (forceRefresh: boolean) =>
    invoke<AiUpdateRadarReport>("check_ai_asset_updates", { forceRefresh }),
  updateClaudePluginMarketplace: (marketplace?: string | null) =>
    invoke<PluginUpdateExecResult>("update_claude_plugin_marketplace", {
      marketplace: marketplace ?? null,
    }),
  updateClaudePlugin: (pluginId: string) =>
    invoke<PluginUpdateExecResult>("update_claude_plugin", { pluginId }),
  getAssetGovernanceSnapshot: () =>
    invoke<AssetGovernanceSnapshot>("get_asset_governance_snapshot"),
  refreshAssetUsageStats: () =>
    invoke<AssetGovernanceSnapshot>("refresh_asset_usage_stats"),
  setAssetGovernanceMeta: (
    assetKind: "skill" | "mcp",
    assetId: string,
    category?: string | null,
    customTags?: string[] | null
  ) =>
    invoke<void>("set_asset_governance_meta", {
      assetKind,
      assetId,
      category: category ?? null,
      customTags: customTags ?? null,
    }),
  setGlobalSkillEngines: (skillDirs: string[], patch: AssetEnginePatch) =>
    invoke<AssetActionReport>("set_global_skill_engines", { skillDirs, patch }),
  setGlobalMcpEngines: (mcpNames: string[], patch: AssetEnginePatch) =>
    invoke<AssetActionReport>("set_global_mcp_engines", { mcpNames, patch }),
  trashGlobalSkills: (skillDirs: string[]) =>
    invoke<AssetActionReport>("trash_global_skills", { skillDirs }),
  trashGlobalMcps: (mcpNames: string[]) =>
    invoke<AssetActionReport>("trash_global_mcps", { mcpNames }),
  restoreTrashedAsset: (trashId: string) =>
    invoke<AssetActionReport>("restore_trashed_asset", { trashId }),
  purgeTrashedAssets: (trashIds: string[]) =>
    invoke<AssetActionReport>("purge_trashed_assets", { trashIds }),
  getRankingsSnapshot: (request?: RankingsRequest | null) =>
    invoke<RankingsSnapshot>("get_rankings_snapshot", {
      request: request ?? null,
    }),
  setProjectValueTier: (
    projectId: string,
    valueTier: ProjectValueTier | null
  ) =>
    invoke<ProjectView>("set_project_value_tier", {
      projectId,
      valueTier,
    }),
  getTelemetryStatus: () => invoke<TelemetryStatus>("get_telemetry_status"),
  rebuildTelemetry: (t3HomeOverride?: string | null) =>
    invoke<TelemetryStatus>("rebuild_telemetry", {
      t3HomeOverride: t3HomeOverride ?? null,
    }),
  ensureTelemetryFresh: (
    t3HomeOverride?: string | null,
    forceFull?: boolean
  ) =>
    invoke<number>("ensure_telemetry_fresh", {
      t3HomeOverride: t3HomeOverride ?? null,
      forceFull: forceFull ?? false,
    }),
  listRetroArchives: (limit?: number) =>
    invoke<RetroArchiveRecord[]>("list_retro_archives", {
      limit: limit ?? 50,
    }),
  saveRetroArchive: (input: SaveRetroArchiveInput) =>
    invoke<RetroArchiveRecord>("save_retro_archive", { input }),
  toggleRetroFlag: (archiveId: string, flagId: string, done: boolean) =>
    invoke<RetroArchiveRecord>("toggle_retro_flag", {
      archiveId,
      flagId,
      done,
    }),
  deleteRetroArchive: (id: string) =>
    invoke<void>("delete_retro_archive", { id }),
  getShowcaseSnapshot: (request?: ShowcaseRequest | null) =>
    invoke<ShowcaseSnapshot>("get_showcase_snapshot", {
      request: request ?? null,
    }),
  upsertShowcaseOverride: (input: UpsertShowcaseOverrideInput) =>
    invoke<ShowcaseOverrideRecord>("upsert_showcase_override", { input }),
  setShowcaseCover: (
    itemKey: string,
    itemKind: string,
    dataUrl: string | null
  ) =>
    invoke<ShowcaseOverrideRecord>("set_showcase_cover", {
      itemKey,
      itemKind,
      dataUrl,
    }),
  addShowcaseMilestone: (input: AddShowcaseMilestoneInput) =>
    invoke<ShowcaseMilestoneRecord>("add_showcase_milestone", { input }),
  deleteShowcaseMilestone: (id: string) =>
    invoke<void>("delete_showcase_milestone", { id }),
  listBookmarks: (entityKind?: string | null) =>
    invoke<BookmarkRecord[]>("list_bookmarks", {
      entityKind: entityKind ?? null,
    }),
  upsertBookmark: (input: UpsertBookmarkInput) =>
    invoke<BookmarkRecord>("upsert_bookmark", { input }),
  removeBookmark: (entityKind: string, entityKey: string) =>
    invoke<boolean>("remove_bookmark", { entityKind, entityKey }),
};

export async function copyTextToClipboard(text: string): Promise<void> {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  document.execCommand("copy");
  document.body.removeChild(textarea);
}
