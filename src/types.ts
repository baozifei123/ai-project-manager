export type LifecycleStage =
  | "inbox"
  | "active"
  | "standby"
  | "archived";

export type ProjectKind = "dev" | "general";

export type ChangeKind = "feature" | "bug" | "polish" | "chore";
export type Priority = "high" | "medium" | "low";
export type ChangeStatus = "open" | "in_progress" | "done" | "dropped";

export type GitState = "none" | "clean" | "dirty";
export type CodeGraphState = "missing" | "indexed" | "stale" | "indexed_no_git";

export interface JobRecord {
  jobId: string;
  projectId: string;
  projectName: string;
  action: string;
  status: "running" | "succeeded" | "failed";
  lines: string[];
  message: string | null;
}

export interface ScanRoot {
  id: string;
  path: string;
  enabled: boolean;
  createdAt: string;
}

export interface IgnoredDirectory {
  id: string;
  path: string;
  reason: string | null;
  createdAt: string;
}

export interface GitStatus {
  initialized: boolean;
  state: GitState;
  branch: string | null;
  dirtyCount: number;
  hasRemote: boolean;
  lastCommitTs: number | null;
  lastCommitSubject: string | null;
}

export type AiEngine = "claude" | "agy" | "t3" | "codex" | "orca";
export type PrimaryWorkbenchMode = "orca" | "t3" | "dual";

export interface AiInitStatus {
  initialized: boolean;
  hasClaudeMd: boolean;
  hasAgentsMd: boolean;
  hasClaudeDir: boolean;
  hasGeminiMd?: boolean;
  hasAgentsDir?: boolean;
  bgIsolation: string | null;
  bgIsolationSource: string | null;
  bgIsolationNone: boolean;
  stale?: boolean;
  staleReason?: string | null;
  commitsSinceInit?: number | null;
  changedFilesSinceInit?: number | null;
  manifestChangedSinceInit?: boolean;
  initDocUpdatedTs?: number | null;
  agentsMdUpdatedTs?: number | null;
  claudeMdUpdatedTs?: number | null;
  geminiMdUpdatedTs?: number | null;
  claudeMdPointsToAgents?: boolean;
  initBaseCommit?: string | null;
}

export interface CodeGraphStatus {
  exists: boolean;
  state: CodeGraphState;
  lastIndexedTs: number | null;
  lagSeconds: number | null;
}

export interface PlanningArtifactInfo {
  name: string;
  relativePath: string;
  fullPath: string;
  modifiedTs: number | null;
  sizeBytes: number;
}

export interface EngineeringHealth {
  git: GitStatus;
  aiInit: AiInitStatus;
  codegraph: CodeGraphStatus;
  planningArtifacts: PlanningArtifactInfo[];
  checkedAt: string;
}

export interface ClaudeActivitySummary {
  lastActiveTs: number | null;
  lastPromptPreview: string | null;
  sessionCount: number;
  memoryCount: number;
}

export interface AgyActivitySummary {
  lastActiveTs: number | null;
  lastSessionId: string | null;
  lastTitle: string | null;
  sessionCount: number;
  liveCount: number;
}

export interface CodexActivitySummary {
  lastActiveTs: number | null;
  lastSessionId: string | null;
  lastTitle: string | null;
  sessionCount: number;
}

export interface NextChange {
  id: string;
  title: string;
  status: ChangeStatus;
  priority: Priority;
}

export type GitHubSyncState =
  | "no_git"
  | "no_remote"
  | "synced"
  | "ahead"
  | "non_github_remote";

export interface ReleaseArtifactInfo {
  name: string;
  relativePath: string;
  fullPath: string;
  parsedVersion: string | null;
  modifiedTs: number | null;
  sizeBytes: number;
}

export interface RunbookCommand {
  id: string;
  label: string;
  command: string;
  source: "detected" | "custom";
}

export interface DeliveryStatus {
  githubState: GitHubSyncState;
  remoteUrl: string | null;
  githubWebUrl: string | null;
  aheadCount: number;
  behindCount: number;
  hasUpstream: boolean;
  headCommit: string | null;
  totalCommits: number;
  latestTag: string | null;
  commitsSinceTag: number | null;
  declaredVersion: string | null;
  manifestFiles: string[];
  artifacts: ReleaseArtifactInfo[];
  releaseDirArtifacts: ReleaseArtifactInfo[];
  prunableArtifacts: ReleaseArtifactInfo[];
  releaseVersionCount: number;
  releaseIgnoredInGitignore: boolean;
  needsGitignoreReleaseRule: boolean;
  releasePolicyInClaudeMd: boolean;
  latestArtifactVersion: string | null;
  hasUnversionedArtifact: boolean;
  versionConsistent: boolean;
  versionMismatchDetail: string | null;
  branchCount: number;
  mergedBranches: string[];
  commitsSinceReview: number | null;
  needsReview: boolean;
  reviewReason: string | null;
  alertsActive: boolean;
}

export interface CompanionCliConfig {
  command: string;
  installCommand?: string | null;
  skillName?: string | null;
  versionArgs?: string | null;
}

export interface SkillEngineVisibility {
  engine: "claude" | "codex" | "agy" | string;
  visible: boolean;
  targetPath: string | null;
}

export interface CliMaturityCheck {
  key: string;
  label: string;
  passed: boolean;
  detail: string;
}

export interface SkillSyncReport {
  skillName: string;
  sourceDir: string;
  synced: string[];
  skipped: string[];
  errors: string[];
  message: string;
}

export interface ProjectCliEntry {
  projectId: string;
  projectName: string;
  projectPath: string;
  config: CompanionCliConfig;
  status: "ready" | "stale" | "missing";
  binaryPath: string | null;
  binaryMtimeTs: number | null;
  lastCommitTs: number | null;
  staleSeconds: number | null;
  version: string | null;
  probeError: string | null;
  skillFound: boolean;
  skillName?: string | null;
  skillPath: string | null;
  skillMtimeTs?: number | null;
  skillStale?: boolean;
  skillStaleSeconds?: number | null;
  summary?: string | null;
  engineVisibility?: SkillEngineVisibility[];
  missingEngines?: string[];
  supportsJson?: boolean | null;
  supportsDryRun?: boolean | null;
  maturityScore?: number;
  maturityChecks?: CliMaturityCheck[];
}

export interface CliDiscoveryCandidate {
  projectId: string;
  projectName: string;
  projectPath: string;
  command: string;
  installCommand: string | null;
  skillName: string | null;
  skillPath: string | null;
  binaryPath: string | null;
  manifestSource: string;
}

export interface DiscoveredLocalBinEntry {
  name: string;
  command: string;
  path: string;
  sizeBytes: number;
  mtimeTs: number | null;
  isSystemTool: boolean;
  matchedSkillName: string | null;
  matchedSkillPath: string | null;
  summary?: string | null;
  engineVisibility?: SkillEngineVisibility[];
  missingEngines?: string[];
  version: string | null;
}

export interface ThirdPartyCliSkillEntry {
  skillName: string;
  skillPath: string;
  inferredCommand: string;
  available: boolean;
  binaryPath: string | null;
  summary?: string | null;
  engineVisibility?: SkillEngineVisibility[];
  missingEngines?: string[];
  version: string | null;
}

export interface CliToolboxOverview {
  localBinDir: string;
  projectClis: ProjectCliEntry[];
  discoveryCandidates?: CliDiscoveryCandidate[];
  unboundCustomBins: DiscoveredLocalBinEntry[];
  systemBins: DiscoveredLocalBinEntry[];
  thirdPartyCliSkills: ThirdPartyCliSkillEntry[];
  probedVersions: boolean;
  checkedAt: string;
}

export interface ProjectView {
  id: string;
  path: string;
  folderName: string;
  displayName: string | null;
  stage: LifecycleStage;
  projectKind: ProjectKind | null;
  priority: Priority;
  groupName: string | null;
  currentFocus: string;
  tags: string[];
  isManual: boolean;
  isMissing: boolean;
  isPinned: boolean;
  isHidden?: boolean;
  sortOrder?: number | null;
  lastReviewedCommit: string | null;
  lastReviewedAt: string | null;
  lastInitCheckedCommit?: string | null;
  lastInitCheckedAt?: string | null;
  skipGithubCheck: boolean;
  skipVersionCheck: boolean;
  skipReviewCheck: boolean;
  customCommands: RunbookCommand[];
  preferredAiEngine?: AiEngine | null;
  companionCli?: CompanionCliConfig | null;
  valueTier?: ProjectValueTier | null;
  createdAt: string;
  updatedAt: string;
  health: EngineeringHealth;
  delivery: DeliveryStatus;
  openChangeCount: number;
  inProgressChangeCount: number;
  highPriorityCount: number;
  progressCount: number;
  nextChange: NextChange | null;
  claudeActivity: ClaudeActivitySummary;
  agyActivity?: AgyActivitySummary;
  codexActivity?: CodexActivitySummary;
}

export type SkillOverrideMode = "on" | "name-only" | "user-invocable-only" | "off";
export type SkillAutoCategory =
  | "dev"
  | "audit"
  | "finance"
  | "office"
  | "media"
  | "thinking"
  | "notes"
  | "other";

export interface ProjectSkillProvenance {
  projectKey: string;
  skillName: string;
  sourceKind: "global" | "local_vault" | "online";
  sourceRef: string;
  writeScope: "local" | "shared";
  sourceMtime: number | null;
  installedAt: string;
  hasSourceUpdate: boolean;
}

export interface SkillItemInfo {
  name: string;
  dirName: string;
  description: string;
  kind: "skill" | "command" | "agent";
  entryPath: string;
  scope?: "project" | "global";
  model?: string | null;
  tools?: string | null;
  autoCategory?: SkillAutoCategory;
  customTags?: string[];
  estimatedAlwaysOnTokens?: number;
  globalOverride?: SkillOverrideMode | null;
  sharedOverride?: SkillOverrideMode | null;
  localOverride?: SkillOverrideMode | null;
  effectiveMode?: SkillOverrideMode;
  effectiveSource?: "local" | "shared" | "global" | "default" | string;
  provenance?: ProjectSkillProvenance | null;
  localGitExcluded?: boolean;
}

export interface PluginItemView {
  id: string;
  name: string;
  marketplace: string | null;
  version: string | null;
  description: string | null;
  installed: boolean;
  globalEnabled: boolean | null;
  sharedEnabled: boolean | null;
  localEnabled: boolean | null;
  effectiveEnabled: boolean;
  effectiveSource: "local" | "shared" | "global" | "default";
  alwaysOnTokens?: number | null;
  onInvokeTokens?: number | null;
  skillsCount?: number;
  commandsCount?: number;
  agentsCount?: number;
  skillNames?: string[];
  commandNames?: string[];
  agentNames?: string[];
}

export interface MarketplacePluginItem {
  id: string;
  name: string;
  marketplace: string;
  description: string;
  author: string | null;
  version: string | null;
  installed: boolean;
  effectiveEnabled: boolean;
  isOfficial: boolean;
  alwaysOnTokens: number | null;
  onInvokeTokens: number | null;
  skillsCount: number;
  commandsCount: number;
  agentsCount: number;
  skillNames?: string[];
  commandNames?: string[];
  agentNames?: string[];
}

export interface PluginInstallResult {
  ok: boolean;
  pluginId: string;
  scope: string;
  message: string;
  needsCommandConfirm: boolean;
  shownCommand: string | null;
  shownCommandSha256: string | null;
  jobId: string | null;
}

export interface ExternalLocalSkillItem {
  name: string;
  dirName: string;
  description: string;
  sourceRoot: string;
  sourceLabel: string;
  sourceDir: string;
  entryPath: string;
  autoCategory: SkillAutoCategory;
  estimatedAlwaysOnTokens: number;
  inGlobal: boolean;
  installedInProject: boolean;
}

export interface OnlineSkillItem {
  id: string;
  name: string;
  repo: string;
  packageSpec: string;
  description: string;
  installs: string | null;
  url: string | null;
}

export interface ContextBudgetSummary {
  skillsTokens: number;
  pluginsTokens: number;
  mcpTokens: number;
  totalTokens: number;
  baselineTotalTokens: number;
  savedTokens: number;
  overriddenGlobalSkillCount: number;
  disabledGlobalMcpCount: number;
}

export interface AiPresetPayload {
  includeMcp: boolean;
  disabledGlobalMcps: string[];
  enabledLocalMcps?: string[];
  agyMcps?: string[];
  codexMcps?: string[];
  includeSkills: boolean;
  skillOverrides: Record<string, SkillOverrideMode>;
  includePlugins: boolean;
  pluginOverrides: Record<string, boolean>;
  includeBehavior: boolean;
  defaultMode: string | null;
  model: string | null;
  outputStyle: string | null;
}

export interface AiConfigPreset {
  id: string;
  name: string;
  description: string;
  isBuiltin: boolean;
  payload: AiPresetPayload;
  createdAt: string;
  updatedAt: string;
}

export interface PresetDiffItem {
  section: "mcp" | "agy" | "codex" | "skill" | "plugin" | "behavior";
  target: string;
  before: string;
  after: string;
  action: "set" | "clear" | "missing_source" | "unsupported_sse";
}

export interface PresetApplyPreview {
  presetId: string;
  presetName: string;
  writeScope: "local" | "shared";
  alignMode: "merge" | "align";
  diffs: PresetDiffItem[];
  unchangedMcps?: Record<string, number>;
  estimatedTokenDelta: number;
  currentTotalTokens: number;
  projectedTotalTokens: number;
}

export interface WorkflowItemView {
  fileName: string;
  name: string;
  description: string;
  phases: string[];
  scope: "project" | "global";
  entryPath: string;
}

export interface HookRuleView {
  event: string;
  matcher: string | null;
  hookType: string;
  summary: string;
  scope: "global" | "shared" | "local";
  timeout: number | null;
  isAsync: boolean;
}

export interface InstructionFileView {
  label: string;
  relativePath: string;
  fullPath: string;
  scope: "global" | "project" | "local" | "rule";
  exists: boolean;
  sizeBytes: number;
  lineCount: number;
  pathsFilter: string | null;
}

export interface BehaviorLayerSnapshot {
  exists: boolean;
  fullPath: string;
  defaultMode: string | null;
  model: string | null;
  outputStyle: string | null;
  allowRules: string[];
  denyRules: string[];
}

export interface ProjectBehaviorProfile {
  global: BehaviorLayerSnapshot;
  shared: BehaviorLayerSnapshot;
  local: BehaviorLayerSnapshot;
  effectiveDefaultMode: string | null;
  effectiveDefaultModeSource: "local" | "shared" | "global" | "default";
  effectiveModel: string | null;
  effectiveModelSource: "local" | "shared" | "global" | "default";
  effectiveOutputStyle: string | null;
  effectiveOutputStyleSource: "local" | "shared" | "global" | "default";
}

export interface McpServerView {
  name: string;
  transport: string;
  targetSummary: string;
  group: "qcc" | "finance" | "general" | "project";
  scope: "global" | "local" | "project" | "dormant";
  enabled: boolean;
  estimatedAlwaysOnTokens?: number;
  hasCredentials?: boolean;
  sourceLabel?: string | null;
}

export interface SettingsFileSummary {
  exists: boolean;
  relativePath: string;
  fullPath: string;
  topLevelKeys: string[];
  allowPermissionCount: number;
  denyPermissionCount: number;
  enabledPlugins: string[];
  disabledMcpjsonServers: string[];
}

export interface ProjectAiProfile {
  projectSkills: SkillItemInfo[];
  projectCommands: SkillItemInfo[];
  projectAgents: SkillItemInfo[];
  globalSkills: SkillItemInfo[];
  globalCommands: SkillItemInfo[];
  globalAgents: SkillItemInfo[];
  plugins: PluginItemView[];
  projectWorkflows: WorkflowItemView[];
  globalWorkflows: WorkflowItemView[];
  hooks: HookRuleView[];
  instructionFiles: InstructionFileView[];
  projectRules: InstructionFileView[];
  globalRules: InstructionFileView[];
  behavior: ProjectBehaviorProfile;
  globalMcps: McpServerView[];
  localProjectMcps?: McpServerView[];
  projectMcps: McpServerView[];
  dormantMcps?: McpServerView[];
  sharedSettings: SettingsFileSummary;
  localSettings: SettingsFileSummary;
  claudeJsonExists: boolean;
  contextBudget?: ContextBudgetSummary;
}

export interface ClaudeSessionInfo {
  sessionId: string;
  sessionName: string | null;
  modifiedTs: number;
  firstPrompt: string | null;
  filePath: string;
}

export interface MemoryFileInfo {
  name: string;
  fullPath: string;
  modifiedTs: number | null;
  sizeBytes: number;
}

export interface ProjectDocsAndMemory {
  summary: ClaudeActivitySummary;
  recentSessions: ClaudeSessionInfo[];
  memoryFiles: MemoryFileInfo[];
  memoryDirSharedWarning: boolean;
}

export interface BatchActionReport {
  succeeded: number;
  skipped: number;
  failed: number;
  errors: string[];
}

export interface GitChangedFile {
  path: string;
  indexStatus: string;
  worktreeStatus: string;
  statusLabel: string;
}

export interface GitStashItem {
  reference: string;
  message: string;
}

export interface GitCommitItem {
  shortHash: string;
  subject: string;
  author: string;
  timestamp: number;
}

export interface GitWorkflowSnapshot {
  currentBranch: string | null;
  branches: string[];
  changedFiles: GitChangedFile[];
  mergingInProgress: boolean;
  conflictedFiles: string[];
  stashes: GitStashItem[];
  recentCommits: GitCommitItem[];
  aheadCount: number;
  behindCount: number;
  hasUpstream: boolean;
  remoteUrl: string | null;
}

export interface GitMergeResult {
  ok: boolean;
  hasConflicts: boolean;
  conflictedFiles: string[];
  message: string;
}

export interface GithubRepoVisibilityInfo {
  nameWithOwner: string;
  visibility: string;
  url: string;
}

export interface PeriodReportProjectItem {
  projectId: string;
  projectName: string;
  groupName?: string | null;
  stage?: string;
  completedChanges: string[];
  progressEntries: string[];
  commitCount: number;
  commitSubjects: string[];
  linesAdded?: number;
  linesDeleted?: number;
  filesChanged?: number;
  newChangesCount?: number;
  tokenTotal?: number;
  tokenBilled?: number;
  tokenMessages?: number;
  codexTokens?: number;
  agyTokens?: number;
  claudeSessions?: number;
  codexSessions?: number;
  t3Sessions?: number;
  agySessions?: number;
  totalSessions?: number;
  sessionTurns?: number;
  isNewProject?: boolean;
  newProjectReason?: string | null;
  isArchivedInPeriod?: boolean;
  sessionOnly?: boolean;
  workloadScore?: number;
}

export interface PeriodNewProjectSummary {
  projectId: string;
  projectName: string;
  groupName: string | null;
  stage: string;
  reason: string;
  commitCount: number;
  linesAdded: number;
  totalSessions: number;
}

export interface PeriodDailyBucket {
  date: string;
  commitCount: number;
  linesAdded: number;
  linesDeleted: number;
  sessionCount: number;
  tokens: number;
  activeProjects: string[];
}

export interface PeriodReport {
  days: number;
  sinceDate: string;
  untilDate: string;
  activeProjectCount: number;
  totalCompletedChanges: number;
  totalProgressEntries: number;
  totalCommits: number;
  totalLinesAdded?: number;
  totalLinesDeleted?: number;
  totalFilesChanged?: number;
  totalNewChanges?: number;
  totalTokens?: number;
  totalBilledTokens?: number;
  totalTokenMessages?: number;
  totalCodexTokens?: number;
  totalAgyTokens?: number;
  totalSessions?: number;
  sessionOnlyProjectCount?: number;
  tokenCacheHitRate?: number | null;
  newProjects?: PeriodNewProjectSummary[];
  archivedInPeriod?: string[];
  dailyActivity?: PeriodDailyBucket[];
  telemetryEpoch?: number;
  elapsedMs?: number;
  projects: PeriodReportProjectItem[];
  markdown: string;
}

export interface TokenCacheStats {
  rangeEntryCount: number;
  rangeBytes: number;
  legacyEntryCount: number;
  legacyBytes: number;
}

export interface TokenRangeRow {
  date: string;
  projectId: string | null;
  projectName: string;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  messages: number;
  costUsd?: number;
}

export interface TokenRangeCoverage {
  sourceExists: boolean;
  discoveredFiles: number;
  parsedFiles: number;
  cachedFiles: number;
  failedFiles: number;
  changingFiles: number;
  malformedUsageLines: number;
  cacheError: boolean;
  elapsedMs: number;
}

export interface TokenRangeOverview {
  startDate: string;
  endDate: string;
  previousStartDate: string;
  previousEndDate: string;
  rows: TokenRangeRow[];
  coverage: TokenRangeCoverage;
}

export interface TokenSessionRank {
  sessionId: string;
  jsonlPath: string;
  title: string;
  projectId: string | null;
  projectName: string;
  projectPath: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  billedTokens: number;
  cacheHitRate: number;
  messages: number;
  lastActiveTs: number;
}

export interface TokenSessionLeaderboard {
  startDate: string;
  endDate: string;
  sessions: TokenSessionRank[];
  totalSessionsScanned: number;
  elapsedMs: number;
}

export type TokenSeriesPreset =
  | "today"
  | "24h"
  | "14d"
  | "30d"
  | "all"
  | "custom";

export type TokenSeriesSource = "auto" | "cc_switch" | "claude_jsonl";
export type TokenSeriesAppFilter =
  | "all"
  | "claude"
  | "codex"
  | "antigravity"
  | "workbuddy"
  | "other";

export interface TokenUsageSeriesQuery {
  preset: TokenSeriesPreset;
  startDate?: string | null;
  endDate?: string | null;
  source?: TokenSeriesSource;
  appFilter?: TokenSeriesAppFilter;
}

export interface TokenSeriesRow {
  bucket: string;
  projectId: string | null;
  projectName: string;
  appType: string;
  isRollup: boolean;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  messages: number;
  costUsd?: number;
}

export interface TokenUsageSeriesOverview {
  preset: TokenSeriesPreset;
  granularity: "hour" | "day";
  activeSource: "cc_switch" | "claude_jsonl";
  ccSwitchAvailable: boolean;
  appFilter: TokenSeriesAppFilter;
  availableApps: string[];
  buckets: string[];
  startLabel: string;
  endLabel: string;
  previousStartLabel: string | null;
  previousEndLabel: string | null;
  rows: TokenSeriesRow[];
  previousRows: TokenSeriesRow[];
  coverage: TokenRangeCoverage;
}

export interface ProgressEntry {
  id: string;
  projectId: string;
  content: string;
  createdAt: string;
  updatedAt: string;
}

export interface ChangeItem {
  id: string;
  projectId: string;
  title: string;
  description: string;
  kind: ChangeKind;
  priority: Priority;
  status: ChangeStatus;
  tags: string[];
  sortOrder?: number;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface GlobalChangeItem extends ChangeItem {
  projectName: string;
  projectPath: string;
  projectStage: LifecycleStage;
}

export interface LinkedWorktree {
  mainPath: string;
  path: string;
  branch: string;
}

export interface ProjectResidue {
  projectId: string | null;
  path: string;
  entries: string[];
  mainPath: string | null;
  protectedReason: string | null;
  recycleBlocked: string | null;
}

export interface DirectoryReport {
  residues: ProjectResidue[];
  worktrees: LinkedWorktree[];
  unavailableRoots: string[];
}

export interface ProjectDetail {
  worktrees?: LinkedWorktree[];
  view: ProjectView;
  progressEntries: ProgressEntry[];
  changeItems: ChangeItem[];
  detectedCommands: RunbookCommand[];
}

export type VisualPreset = "neutral" | "paper" | "obsidian" | "vanguard";
export type UiDensity = "comfortable" | "compact";

export interface SpotlightShortcutStatus {
  enabled: boolean;
  shortcut: string;
  registered: boolean;
  conflictMessage: string | null;
}

export type FloatingBallDisplayMode = "hover" | "active" | "always";
export type FloatingBallThemeMode = "obsidian" | "follow" | "light";

export interface AutostartStatus {
  enabled: boolean;
  silentLaunch: boolean;
  batterySafe: boolean;
  pointsToCurrentExe: boolean;
  taskName: string;
}

/** 文件导入和快照恢复均返回覆盖前的安全副本。 */
export interface BackupSnapshot {
  filename: string;
  path: string;
  kind: "manual" | "auto";
  createdAt: string;
  sizeBytes: number;
  projectCount: number;
  changeItemCount: number;
  progressCount: number;
}

export interface AppSettings {
  editorCommand: string;
  terminalCommand: string;
  theme: "system" | "light" | "dark";
  staleThresholdMinutes: number;
  closeToTray: boolean;
  launchAtLogin: boolean;
  silentLaunchAtLogin?: boolean;
  releaseKeepVersions: number;
  stealthShortcutEnabled: boolean;
  spotlightShortcutEnabled?: boolean;
  spotlightShortcut?: string;
  floatingBallEnabled?: boolean;
  floatingBallDisplayMode?: FloatingBallDisplayMode;
  floatingBallTheme?: FloatingBallThemeMode;
  floatingBallMaxItems?: number;
  autoTrustManagedProjects?: boolean;
  visualPreset?: VisualPreset;
  uiDensity?: UiDensity;
  subtleAudioEnabled?: boolean;
  extraSkillDirs?: string[];
  defaultAiEngine?: AiEngine;
  agyDefaultMode?: "" | "auto" | "accept-edits" | "plan";
  agyDefaultModel?: string;
  agyDefaultEffort?: "" | "low" | "medium" | "high" | "xhigh" | "max";
  agyBgPermissionMode?: "auto" | "skip-permissions" | "default";
  includeAgyDesktopSessions?: boolean;
  t3codeHomePath?: string;
  t3DefaultProvider?: string;
  t3DefaultModel?: string;
  codexDefaultModel?: string;
  codexDefaultSandbox?: "" | "read-only" | "workspace-write" | "danger-full-access";
  codexDefaultApproval?: "" | "on-request" | "never";
  orcaCliPath?: string;
  orcaDefaultAgent?: string;
  orcaDefaultSurface?: "" | "chat" | "terminal";
  floatingBallShowOrca?: boolean;
  floatingBallGroupChildren?: boolean;
  orcaAutoSyncStage?: boolean;
  primaryWorkbench?: PrimaryWorkbenchMode;
  t3ArchiveMode?: boolean;
  enabledAiEngines?: AiEngine[];
  autoSyncStageToSessions?: boolean;
  autoDiscoverProjects?: boolean;
  autoImportT3Projects?: boolean;
  promptProgressOnSessionClose?: boolean;
  ignoredCliCommands?: string[];
  t3ContextWarnTokens?: number;
  t3ContextCriticalTokens?: number;
  t3CodexContextWarnTokens?: number;
  t3CodexContextCriticalTokens?: number;
  t3ContextZombieIdleDays?: number;
  t3ContextNotifyEnabled?: boolean;
  staleArchiveDays?: number;
  autoArchiveIdleSessions?: boolean;
  promptTemplates?: import("./lib/promptTemplates").PromptTemplate[] | null;
}

export interface T3ProjectActivitySummary {
  workspaceRoot: string;
  activeThreads: number;
  runningThreads: number;
  archivedThreads?: number;
  lastActiveTs: number | null;
  isArchived?: boolean;
}

export interface AutoDiscoveredProject {
  id: string;
  path: string;
  folderName: string;
  stage: LifecycleStage;
  sources: string[];
}

export interface ScanProgressEvent {
  phase: "discovering" | "probing" | "saving" | "done" | "cancelled" | string;
  scannedCount: number;
  totalCount: number;
  currentPath: string | null;
  newlyDiscovered: number;
  message: string;
}

export interface DiscoveryCandidateItem {
  path: string;
  folderName: string;
  sources: string[];
  initialStage: LifecycleStage;
  lastActiveTs: number | null;
  sessionCount: number;
  liveCount: number;
  rolledUpFrom?: string | null;
  managedParent?: string | null;
  isUserHome?: boolean;
}

export interface DigestDeliveryAlert {
  projectId: string;
  projectName: string;
  path: string;
  reasons: string[];
}

export interface DigestCliAlert {
  projectId: string;
  projectName: string;
  command: string;
  status: string;
}

export interface GlobalDigestReport {
  generatedAt: string;
  totalIssues: number;
  aiUpdatesOutdated: number;
  aiUpdatesCheckedAt: string | null;
  cliAlerts: DigestCliAlert[];
  deliveryAlerts: DigestDeliveryAlert[];
  cleanableWorktrees: number;
  cleanableWorktreeBytes: number;
  summary: string;
}

export interface BatchCommandItemResult {
  projectId: string;
  projectName: string;
  path: string;
  ok: boolean;
  exitCode: number | null;
  durationMs: number;
  stdout: string;
  stderr: string;
  skippedReason?: string | null;
}

export interface BatchCommandReport {
  command: string;
  dryRun: boolean;
  total: number;
  succeeded: number;
  failed: number;
  skipped: number;
  results: BatchCommandItemResult[];
}

export interface UnmanagedT3ProjectCandidate {
  path: string;
  folderName: string;
  title: string;
  activeThreads: number;
  runningThreads: number;
  totalThreads: number;
  lastActiveTs: number | null;
  isUserHome: boolean;
  managedParent: string | null;
}

export interface SessionLinkageSyncReport {
  t3Archived: number;
  t3Unarchived: number;
  t3Pinned: number;
  t3Unpinned: number;
  t3ThreadsArchived?: number;
  t3ThreadsUnarchived?: number;
  aiPmUpdated?: number;
  claudeHidden: number;
  claudeRestored: number;
  skippedRunning: number;
  t3ArchivedIds: string[];
  t3UnarchivedIds: string[];
  t3PinnedIds: string[];
  t3UnpinnedIds: string[];
  t3ThreadsArchivedIds?: string[];
  t3ThreadsUnarchivedIds?: string[];
  aiPmUpdatedIds?: string[];
  claudeHiddenIds: string[];
  claudeRestoredIds: string[];
  errors?: string[];
  message: string;
}

export interface AgentSessionEntry {
  id: string;
  sessionId: string | null;
  name: string | null;
  note?: string | null;
  cwd: string | null;
  state: string;
  tempo: string | null;
  detail: string | null;
  updatedAt: string | null;
  createdAt: string | null;
  completedAt?: string | null;
  isUnread?: boolean;
  isLive: boolean;
  livePids: number[];
  isPinned: boolean;
  isProtectedSession: boolean;
  isProtectedByProject: boolean;
  isProtected: boolean;
  forkParentSessionId?: string | null;
}

export interface HiddenAgentEntry {
  id: string;
  sessionId: string | null;
  name: string | null;
  note?: string | null;
  cwd: string | null;
  detail: string | null;
  originalState: string;
  wasPinned: boolean;
  wasLive: boolean;
  hiddenAt: string;
  hiddenByGlobalToggle: boolean;
  isProtected: boolean;
  vaultFolderExists: boolean;
}

export interface AgentStealthOverview {
  stealthActive: boolean;
  pinOnRestore: boolean;
  autoHideEnabled?: boolean;
  autoHideHours?: number;
  autoHideSkipPinned?: boolean;
  autoHideSkipLive?: boolean;
  autoHideKeepPerProject?: number;
  autoHideProtectedStages?: LifecycleStage[];
  autoHideStagePolicy?: "keep_recent" | "skip_all";
  autoHibernateEnabled?: boolean;
  autoHibernateMinutes?: number;
  vaultDir: string;
  manifestPath: string;
  protectedSessionIds: string[];
  protectedProjectPaths: string[];
  visibleAgents: AgentSessionEntry[];
  hiddenAgents: HiddenAgentEntry[];
  liveCount: number;
  workingLiveCount: number;
  idleLiveCount?: number;
  hiddenCount: number;
  globalHiddenCount?: number;
  unreadCount?: number;
  agySessions?: AgySessionEntry[];
}

export interface HibernateReport {
  stopped: string[];
  skipped: string[];
  failed: string[];
  message: string;
}

export interface AutoHideRunInfo {
  at: string;
  hiddenCount: number;
}

export interface SkippedWorkingAgent {
  id: string;
  name: string | null;
  cwd: string | null;
}

export interface StealthActionReport {
  action: "hide" | "restore" | "noop";
  succeeded: string[];
  skippedWorking: SkippedWorkingAgent[];
  failed: string[];
  stealthActive: boolean;
  hiddenCount: number;
  globalHiddenCount?: number;
  message: string;
}

export interface RecoverableAgentSession {
  shortId: string;
  sessionId: string;
  jsonlPath: string;
  cwd: string | null;
  name: string;
  firstPrompt: string | null;
  lastSummary: string | null;
  createdAt: string | null;
  updatedAt: string;
  updatedTs: number;
  fileSize: number;
  wasPinned: boolean;
}

export interface RestoreDeletedReport {
  restored: string[];
  skipped: string[];
  failed: string[];
  message: string;
}

export interface JobsTmpStats {
  jobsTmpBytes: number;
  vaultTmpBytes: number;
  totalBytes: number;
  cleanableDirCount: number;
  skippedLiveCount: number;
}

export interface CleanTmpReport {
  freedBytes: number;
  cleanedDirCount: number;
  skippedLiveCount: number;
  message: string;
}

export interface SessionSearchHit {
  sessionId: string;
  shortId: string;
  jsonlPath: string;
  cwd: string | null;
  name: string;
  snippet: string;
  updatedTs: number;
  cardState: "blocked" | "working" | "live" | "visible" | "hidden" | "deleted";
  engine?: AiEngine;
}

export type SearchScope = "sessions" | "overview" | "palette" | "t3_pane" | "stealth" | "codex";

export interface SearchOptions {
  searchScope?: SearchScope;
  deepBody?: boolean;
}

export interface SearchStatus {
  searchMode?: "metadata" | "recent" | "fts";
  truncated?: boolean;
  cancelled?: boolean;
}

export interface T3SearchResponse extends SearchStatus {
  hits: T3MessageSearchHit[];
}

export interface SessionSearchResponse extends SearchStatus {
  hits: SessionSearchHit[];
  totalIndexed: number;
  newlyIndexed: number;
}

export interface SessionIndexStats {
  totalIndexed: number;
  newlyIndexed: number;
}

export interface SkillSecurityFinding {
  severity: "high" | "medium";
  ruleId: string;
  title: string;
  file: string;
  line: number;
  snippet: string;
}

export interface SkillSecurityReport {
  level: "safe" | "caution" | "high";
  scannedFiles: number;
  highCount: number;
  mediumCount: number;
  findings: SkillSecurityFinding[];
}

export interface SessionSummaryExtract {
  sessionId: string | null;
  jobId: string | null;
  projectPath: string | null;
  sessionName: string | null;
  summary: string;
  suggestedFocus: string;
  assistantMessageAt: string | null;
  transcriptPath: string | null;
}

export interface ClaudeTrustAuditItem {
  path: string;
  label: string;
  source: "managed_project" | "scan_root" | "external_agent_dir" | string;
  trusted: boolean;
  hasCaseConflict: boolean;
  sessionCount: number;
}

export interface ClaudeTrustOverview {
  claudeJsonExists: boolean;
  totalManaged: number;
  untrustedManagedCount: number;
  caseConflictCount: number;
  untrustedExternalCount: number;
  untrustedManagedItems: ClaudeTrustAuditItem[];
  untrustedExternalItems: ClaudeTrustAuditItem[];
}

export interface ClaudeTrustFixReport {
  updatedPaths: number;
  fixedCaseConflicts: number;
  message: string;
}

export interface AgyCliStatus {
  available: boolean;
  binaryPath: string | null;
  version: string | null;
}

export interface AgySessionEntry {
  isArchived?: boolean;
  id: string;
  shortId: string;
  name: string;
  preview: string;
  cwd: string | null;
  workspaces: string[];
  state: "working" | "blocked" | "idle" | string;
  rawStatus: string;
  isLive: boolean;
  stepCount: number;
  updatedTs: number | null;
  updatedAt: string | null;
  sourceApp: "cli" | "desktop" | string;
  isPinned?: boolean;
  note?: string | null;
  isUnread?: boolean;
  parentConversationId?: string | null;
  spawnerConversationId?: string | null;
  nestingDepth?: number;
  agentName?: string | null;
}

export interface AgyTrustOverview {
  settingsPath: string;
  totalTrustedWorkspaces: number;
  managedTotal: number;
  managedTrustedCount: number;
  managedUntrustedCount: number;
  unmanagedUntrustedCount: number;
  managedItems: ClaudeTrustAuditItem[];
  unmanagedItems: ClaudeTrustAuditItem[];
}

export interface AgyRuleFileInfo {
  name: string;
  relPath: string;
  fullPath: string;
  scope: "project" | "project_rule" | "global_rule" | string;
  sizeBytes: number;
  estimatedTokens: number;
  exceedsPerFileCap: boolean;
}

export interface AgyPluginItem {
  name: string;
  version: string | null;
  description: string;
  enabled: boolean;
  scope: string;
  path?: string | null;
  hasMcp: boolean;
  hasHooks: boolean;
  skillsCount: number;
  hasRules: boolean;
  isManagedMcpBundle: boolean;
}

export interface AgyMcpServerDetail {
  name: string;
  transport: "stdio" | "http" | "sse" | string;
  targetSummary: string;
  scope: "project" | "global" | "plugin" | string;
  enabled: boolean;
  group: "general" | "qcc" | "finance" | string;
  estimatedTokens: number;
  command: string | null;
  args: string[];
  url: string | null;
  envKeys: string[];
  headerKeys: string[];
  pluginName: string | null;
}

export interface AgySyncableClaudeMcp {
  name: string;
  sourceScope: "project_mcp_json" | "project_local" | "global" | string;
  transport: string;
  targetSummary: string;
  group: string;
  supportedByAgy: boolean;
  unsupportedReason: string | null;
  existsInAgyProject: boolean;
  existsInAgyGlobal: boolean;
  hasSecrets: boolean;
}

export interface AgyMcpSyncSelection {
  name: string;
  sourceScope: string;
}

export interface AgySkillsManifestEntry {
  scope: "global" | "project" | string;
  entryType: "entry" | "inherit" | string;
  path: string;
  resolvedPath: string;
  exists: boolean;
  includeOnly: string[];
  exclude: string[];
  skillCount: number;
}

export interface AgyHookEntry {
  name: string;
  scope: "global" | "project" | string;
  filePath: string;
  enabled: boolean;
  events: string[];
  handlerCount: number;
  summary: string;
}

export interface AgyBehaviorSnapshot {
  isTrustedWorkspace: boolean;
  globalPermissionAllows: string[];
  defaultModel: string;
  defaultMode: string;
  defaultEffort: string;
  configJsonPath: string;
  cliSettingsPath: string;
}

export interface AgyContextBudget {
  rulesTokens: number;
  rulesBudgetLimit: number;
  activeSkillsCount: number;
  excludedSkillsCount: number;
  skillsTokens: number;
  activeMcpCount: number;
  mcpTokens: number;
  totalTokens: number;
}

export interface AgyMarketplacePluginItem {
  id: string;
  name: string;
  marketplace: string;
  description: string;
  author: string | null;
  version: string | null;
  isOfficial: boolean;
  installedInAgy: boolean;
  localInstallSupported: boolean;
  alwaysOnTokens: number | null;
  onInvokeTokens: number | null;
  skillsCount: number;
  commandsCount: number;
  agentsCount: number;
  skillNames: string[];
  commandNames: string[];
  agentNames: string[];
}

export interface CuratedSkillItem {
  key: string;
  name: string;
  description: string;
  directory: string;
  repoOwner: string;
  repoName: string;
  repoBranch: string;
  readmeUrl: string | null;
  packageSpec: string;
  autoCategory: string;
}

export interface ProjectAgyProfile {
  projectPath: string;
  cliStatus: AgyCliStatus;
  hasGeminiMd: boolean;
  hasAgentsMd: boolean;
  hasAgentsDir: boolean;
  hasClaudeMd: boolean;
  projectSkills: SkillItemInfo[];
  globalSkills: SkillItemInfo[];
  skillsManifests: AgySkillsManifestEntry[];
  skillShadowMap: Record<string, string[]>;
  projectMcpServers: McpServerView[];
  globalMcpServers: McpServerView[];
  projectMcpDetails: AgyMcpServerDetail[];
  globalMcpDetails: AgyMcpServerDetail[];
  pluginMcpDetails: AgyMcpServerDetail[];
  dormantCcSwitchMcps: AgySyncableClaudeMcp[];
  legacyProjectMcpCount: number;
  legacyProjectMcpPath: string | null;
  projectMcpPluginName: string;
  needsPluginMigration: boolean;
  legacyDisabledCount: number;
  projectMcpPluginPath: string;
  projectMcpPluginEnabled: boolean;
  projectMcpGitExcluded: boolean;
  rules: AgyRuleFileInfo[];
  plugins: AgyPluginItem[];
  hooks: AgyHookEntry[];
  behavior: AgyBehaviorSnapshot;
  contextBudget: AgyContextBudget;
  claudeSyncableSkillsCount: number;
  claudeSyncableMcpCount: number;
  claudeSyncableMcps: AgySyncableClaudeMcp[];
}

export interface AgySyncReport {
  syncedCount: number;
  skippedCount: number;
  names: string[];
  message: string;
}

export interface AgyUsageReport {
  available: boolean;
  signedIn: boolean;
  binaryVersion: string | null;
  summaryText: string | null;
  rawJson: Record<string, unknown> | null;
  error: string | null;
  fetchedAt: string;
}

export interface T3CliStatus {
  available: boolean;
  binaryPath: string | null;
  version: string | null;
}

export interface T3ThreadItem {
  threadId: string;
  title: string;
  status: string;
  provider: string | null;
  model: string | null;
  link: string | null;
  updatedAt: string | null;
  archived?: boolean;
  settled: boolean;
  pinned: boolean;
  itemCount: number;
}

export interface T3ThreadLaunchReport {
  threadId: string;
  title: string;
  link: string | null;
  status: string;
  message: string;
}

export interface DiscoveredAgentDir {
  path: string;
  folderName: string;
  visibleCount: number;
  liveCount: number;
  activeInViewCount: number;
  hiddenCount: number;
  isUserHome: boolean;
  managedParent: string | null;
}

export interface ActionJobEvent {
  jobId: string;
  projectId: string;
  projectName: string;
  action: string;
  status: "running" | "succeeded" | "failed";
  line: string | null;
  message: string | null;
}

export const PRIORITY_ORDER: Priority[] = ["high", "medium", "low"];

export const PRIORITY_RANK: Record<Priority, number> = {
  high: 0,
  medium: 1,
  low: 2,
};

export const NEXT_PRIORITY: Record<Priority, Priority> = {
  high: "medium",
  medium: "low",
  low: "high",
};

export const STAGE_META: Record<
  LifecycleStage,
  {
    label: string;
    shortLabel: string;
    dotClass: string;
    badgeClass: string;
    selectClass: string;
    topBarClass: string;
  }
> = {
  inbox: {
    label: "待整理",
    shortLabel: "待整理",
    dotClass: "bg-slate-400",
    badgeClass:
      "bg-[var(--surface-subtle)] text-[var(--text-secondary)] border-[var(--border-hairline)]",
    selectClass:
      "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)]",
    topBarClass: "bg-slate-400",
  },
  active: {
    label: "进行中",
    shortLabel: "进行中",
    dotClass: "bg-emerald-500",
    badgeClass:
      "bg-[var(--tone-ok-soft)] text-[var(--tone-ok)] border-[var(--tone-ok-border)]",
    selectClass:
      "border-[var(--tone-ok-border)] bg-[var(--tone-ok-soft)] text-[var(--tone-ok)]",
    topBarClass: "bg-emerald-500",
  },
  standby: {
    label: "待命",
    shortLabel: "待命",
    dotClass: "bg-slate-400",
    badgeClass:
      "bg-[var(--surface-subtle)] text-[var(--text-secondary)] border-[var(--border-hairline)]",
    selectClass:
      "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)]",
    topBarClass: "bg-slate-400",
  },
  archived: {
    label: "已归档",
    shortLabel: "归档",
    dotClass: "bg-zinc-400",
    badgeClass:
      "bg-[var(--surface-subtle)] text-[var(--text-muted)] border-[var(--border-hairline)]",
    selectClass:
      "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)]",
    topBarClass: "bg-zinc-400",
  },
};

export const PROJECT_KIND_META: Record<
  ProjectKind,
  { label: string; badgeClass: string }
> = {
  dev: {
    label: "开发",
    badgeClass:
      "bg-[var(--surface-subtle)] text-[var(--text-secondary)] border-[var(--border-hairline)]",
  },
  general: {
    label: "普通",
    badgeClass:
      "bg-[var(--surface-subtle)] text-[var(--text-muted)] border-[var(--border-hairline)]",
  },
};

export const STAGE_ORDER: LifecycleStage[] = [
  "inbox",
  "active",
  "standby",
  "archived",
];

export const KIND_META: Record<
  ChangeKind,
  { label: string; badgeClass: string }
> = {
  feature: {
    label: "功能",
    badgeClass:
      "bg-[var(--surface-subtle)] text-[var(--text-secondary)] border-[var(--border-hairline)]",
  },
  bug: {
    label: "修复",
    badgeClass:
      "bg-[var(--tone-danger-soft)] text-[var(--tone-danger)] border-[var(--tone-danger-border)]",
  },
  polish: {
    label: "优化",
    badgeClass:
      "bg-[var(--surface-subtle)] text-[var(--text-secondary)] border-[var(--border-hairline)]",
  },
  chore: {
    label: "杂项",
    badgeClass:
      "bg-[var(--surface-subtle)] text-[var(--text-muted)] border-[var(--border-hairline)]",
  },
};

export const PRIORITY_META: Record<
  Priority,
  { label: string; badgeClass: string; dotClass: string }
> = {
  high: {
    label: "高",
    badgeClass:
      "bg-[var(--tone-danger-soft)] text-[var(--tone-danger)] border-[var(--tone-danger-border)]",
    dotClass: "bg-rose-500",
  },
  medium: {
    label: "中",
    badgeClass:
      "bg-[var(--surface-subtle)] text-[var(--text-secondary)] border-[var(--border-hairline)]",
    dotClass: "bg-slate-400",
  },
  low: {
    label: "低",
    badgeClass:
      "bg-[var(--surface-base)] text-[var(--text-muted)] border-[var(--border-hairline)]",
    dotClass: "bg-zinc-400",
  },
};

export const STATUS_META: Record<
  ChangeStatus,
  { label: string; badgeClass: string }
> = {
  open: {
    label: "待处理",
    badgeClass:
      "bg-[var(--surface-subtle)] text-[var(--text-secondary)] border-[var(--border-hairline)]",
  },
  in_progress: {
    label: "进行中",
    badgeClass:
      "bg-[var(--accent-soft)] text-[var(--accent)] border-[var(--accent-border)]",
  },
  done: {
    label: "已完成",
    badgeClass:
      "bg-[var(--tone-ok-soft)] text-[var(--tone-ok)] border-[var(--tone-ok-border)]",
  },
  dropped: {
    label: "已取消",
    badgeClass:
      "bg-[var(--surface-base)] text-[var(--text-muted)] border-[var(--border-hairline)] line-through",
  },
};

export const NEXT_CHANGE_STATUS: Record<ChangeStatus, ChangeStatus> = {
  open: "in_progress",
  in_progress: "done",
  done: "open",
  dropped: "open",
};

export function projectTitle(p: {
  displayName: string | null;
  folderName: string;
}): string {
  return p.displayName?.trim() || p.folderName;
}

// ============================================================================
// T3 Code Batch Management Types
// ============================================================================

export interface T3EnvironmentStatus {
  t3Home: string;
  stateDbPath: string;
  stateDbExists: boolean;
  stateDbBytes: number;
  worktreesDir: string;
  cliPath: string | null;
  desktopExePath: string | null;
  serverOnline: boolean;
  serverOrigin: string | null;
  serverPid: number | null;
  serverVersion: string | null;
  serverStartedAt: string | null;
}

export interface T3ModelOption {
  provider: string;
  model: string;
  label: string;
}

export interface T3ProjectEntry {
  projectId: string;
  title: string;
  workspaceRoot: string;
  pathExists: boolean;
  defaultProvider: string | null;
  defaultModel: string | null;
  defaultThreadEnvMode: string | null;
  scriptsCount: number;
  trackedFoldersCount: number;
  autoPull: boolean;
  isPinned: boolean;
  pinnedAt: string | null;
  isArchived: boolean;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  threadCount: number;
  activeThreadCount: number;
  archivedThreadCount: number;
  runningThreadCount: number;
  linkedAiPmProjectId: string | null;
  linkedAiPmProjectName: string | null;
}

export interface T3UnregisteredProject {
  aiPmProjectId: string;
  name: string;
  path: string;
  stage: string;
  pathExists: boolean;
}

export interface T3ThreadEntry {
  threadId: string;
  projectId: string;
  projectTitle: string;
  workspaceRoot: string;
  title: string;
  provider: string;
  model: string | null;
  runtimeMode: string;
  interactionMode: string;
  latestRunStatus: string;
  isRunning: boolean;
  activeSubagentCount?: number;
  activeSubagentTitle?: string | null;
  waitingTaskCount?: number;
  waitingTaskTitle?: string | null;
  isPinned: boolean;
  pinnedAt: string | null;
  isArchived: boolean;
  archivedAt: string | null;
  isSettled: boolean;
  settledAt: string | null;
  isSnoozed: boolean;
  snoozedUntil: string | null;
  isSubagent: boolean;
  parentThreadId?: string | null;
  branch: string | null;
  worktreePath: string | null;
  itemCount: number;
  idleDays: number;
  createdAt: string;
  updatedAt: string;
  linkedPrUrl: string | null;
  activeProviderThreadId?: string | null;
  contextUsedTokens?: number | null;
  contextMaxTokens?: number | null;
}

export interface T3Overview {
  env: T3EnvironmentStatus;
  projects: T3ProjectEntry[];
  threads: T3ThreadEntry[];
  unregisteredProjects: T3UnregisteredProject[];
  availableModels: T3ModelOption[];
  totalProjects: number;
  totalThreads: number;
  activeThreads: number;
  archivedThreads: number;
  settledThreads: number;
  runningThreads: number;
  softDeletedThreads: number;
  fetchedAt: string;
}

export interface T3BatchProgressEvent {
  opId: string;
  kind: string;
  total: number;
  completed: number;
  succeeded: number;
  skipped: number;
  failed: number;
  currentLabel: string;
  done: boolean;
  cancelled: boolean;
}

export interface T3BatchItemOutcome {
  id: string;
  label: string;
  status: "ok" | "skipped" | "failed" | string;
  detail: string;
}

export interface T3BatchActionReport {
  opId: string;
  action: string;
  dryRun: boolean;
  total: number;
  succeeded: number;
  skipped: number;
  failed: number;
  cancelled: boolean;
  items: T3BatchItemOutcome[];
  summary: string;
}

export type T3ThreadBatchAction =
  | "archive"
  | "unarchive"
  | "pin"
  | "unpin"
  | "rename_prefix"
  | "rename_suffix"
  | "rename_replace"
  | "delete"
  | "interrupt"
  | "send_message";

export interface T3ThreadBatchRequest {
  homeOverride?: string | null;
  threadIds: string[];
  action: T3ThreadBatchAction;
  skipRunning?: boolean;
  skipPinned?: boolean;
  dryRun?: boolean;
  textArg?: string | null;
  replaceWith?: string | null;
}

export interface T3BatchStartThreadsRequest {
  homeOverride?: string | null;
  projectIds: string[];
  message: string;
  title?: string | null;
  provider?: string | null;
  model?: string | null;
  worktreeBase?: string | null;
  branchPrefix?: string | null;
  dryRun?: boolean;
}

export type T3ProjectBatchAction =
  | "archive"
  | "unarchive"
  | "pin"
  | "unpin"
  | "remove"
  | "update_defaults";

export interface T3ProjectBatchRequest {
  homeOverride?: string | null;
  projectIds: string[];
  action: T3ProjectBatchAction;
  forceRemove?: boolean;
  defaultProvider?: string | null;
  defaultModel?: string | null;
  defaultThreadEnvMode?: string | null;
  dryRun?: boolean;
}

export interface T3ImportProjectsRequest {
  homeOverride?: string | null;
  items: { path: string; title?: string | null }[];
  dryRun?: boolean;
}

export interface T3WorktreeEntry {
  path: string;
  name: string;
  parentRepoPath: string | null;
  branch: string | null;
  status: "active" | "archived_only" | "orphan" | string;
  linkedThreadId: string | null;
  linkedThreadTitle: string | null;
  dirtyCount: number;
  unpushedCount: number;
  diskBytes: number;
  modifiedAt: string | null;
  lockedBySafety: boolean;
  safetyReason: string | null;
  insideT3Worktrees: boolean;
}

export interface T3WorktreeScanReport {
  worktreesDir: string;
  entries: T3WorktreeEntry[];
  totalBytes: number;
  orphanCount: number;
  orphanBytes: number;
  dirtyOrUnpushedCount: number;
}

export interface T3WorktreeCleanRequest {
  homeOverride?: string | null;
  paths: string[];
  useRecycleBin?: boolean;
  forceDirty?: boolean;
  dryRun?: boolean;
}

export interface ExternalSessionItem {
  uid: string;
  source: "claude" | "codex" | "antigravity" | string;
  sessionId: string;
  title: string;
  preview: string;
  cwd: string | null;
  filePath: string | null;
  turnCount: number;
  updatedAt: string | null;
  updatedTs: number | null;
  alreadyInT3: boolean;
  matchedT3ProjectId: string | null;
  matchedT3ProjectTitle: string | null;
  nativeResumeCandidate: boolean;
}

export interface T3MigrationPlanItem {
  uid: string;
  source: string;
  sessionId: string;
  title: string;
  cwd: string | null;
  targetProjectId: string | null;
  targetProjectTitle: string;
  willCreateProject: boolean;
  alreadyInT3: boolean;
  strategy: "native_resume_or_handoff" | "structured_handoff" | string;
  strategyReason: string;
  handoffMarkdown: string;
  charCount: number;
}

export interface T3MigrationPlanRequest {
  homeOverride?: string | null;
  sessionUids: string[];
  maxTurns?: number;
  preferHandoffOnly?: boolean;
}

export interface T3MigrationExecuteItem {
  uid: string;
  source: string;
  sessionId: string;
  title: string;
  cwd: string | null;
  targetProjectId: string | null;
  strategy: string;
  handoffMarkdown: string;
}

export interface T3MigrationExecuteRequest {
  homeOverride?: string | null;
  items: T3MigrationExecuteItem[];
  autoCreateMissingProjects?: boolean;
  skipAlreadyInT3?: boolean;
  provider?: string | null;
  model?: string | null;
  dryRun?: boolean;
}

export interface T3ThreadMessagePreview {
  messageId: string;
  role: string;
  text: string;
  createdAt: string;
}

export interface T3ThreadPreview {
  threadId: string;
  title: string;
  projectTitle: string;
  workspaceRoot: string;
  totalMessages: number;
  messages: T3ThreadMessagePreview[];
}

export interface T3NativeImportCandidate {
  path: string;
  title: string;
  projectId: string | null;
  sources: string[];
  threadCount: number;
  lastActiveAt: string | null;
  alreadyImported: boolean;
}

export interface T3NativeImportTarget {
  path: string;
  title?: string | null;
  projectId?: string | null;
}

export interface T3NativeImportRequest {
  homeOverride?: string | null;
  targets: T3NativeImportTarget[];
  autoCreateMissingProjects?: boolean;
  dryRun?: boolean;
}

export interface T3MessageSearchHit {
  threadId: string;
  projectId: string;
  projectTitle: string;
  workspaceRoot: string;
  threadTitle: string;
  messageId: string;
  role: string;
  snippet: string;
  matchedAt: string;
  matchCount: number;
  isArchived: boolean;
  isSettled: boolean;
}

export interface T3ExportMarkdownRequest {
  homeOverride?: string | null;
  threadIds: string[];
  destinationPath: string;
  mergeIntoSingleFile?: boolean;
}

export interface T3ExportMarkdownReport {
  exportedCount: number;
  writtenFiles: string[];
  summary: string;
}

export interface T3FloatingBallSession {
  children?: T3FloatingBallSession[];
  inlineParentId?: string | null;
  threadId: string;
  projectId: string;
  projectTitle: string;
  workspaceRoot: string;
  title: string;
  provider: string;
  state:
    | "blocked"
    | "working"
    | "waiting"
    | "rate_limited"
    | "failed"
    | "interrupted"
    | "completed"
    | string;
  isLive: boolean;
  isUnread: boolean;
  markedUnreadAt?: string | null;
  isStickyIssue?: boolean;
  needsReply?: boolean;
  updatedAt: string;
  startedAt?: string | null;
  latestRunId?: string | null;
  activeSubagentCount?: number;
  activeSubagentTitle?: string | null;
  failedSubagentTitle?: string | null;
  waitingTaskCount?: number;
  waitingTaskTitle?: string | null;
  failureClass?: string | null;
  failureMessage?: string | null;
  resetAt?: string | null;
  hostedNativeIds: string[];
  activeProviderThreadId?: string | null;
  contextUsedTokens?: number | null;
  contextMaxTokens?: number | null;
}

export interface T3FloatingBallSnapshot {
  serverOnline: boolean;
  liveCount: number;
  workingCount: number;
  waitingCount?: number;
  blockedCount: number;
  unreadCount: number;
  sessions: T3FloatingBallSession[];
  hostedNativeIds: string[];
}

export interface CodexCliStatus {
  available: boolean;
  binaryPath: string | null;
  version: string | null;
  codexHome: string;
  configPath: string;
}

export interface CodexFloatingBallSession {
  id: string;
  cwd: string | null;
  title: string;
  updatedAt: string;
  startedAt: string | null;
  isLive: boolean;
  state: "working" | "completed";
  isUnread: boolean;
  preview: string;
}

export interface CodexFloatingBallSnapshot {
  sessions: CodexFloatingBallSession[];
}

export interface CodexSessionEntry {
  isRunning?: boolean;
  id: string;
  name: string;
  preview: string;
  cwd: string | null;
  model: string | null;
  gitBranch: string | null;
  archived: boolean;
  isPinned: boolean;
  tokensUsed: number;
  updatedAt: string | null;
  updatedTs: number | null;
  rolloutPath: string | null;
}

export interface McpMonitorNotice {
  checkedAt: number;
  problems: string[];
  repaired: number;
}

export interface McpProbeResult {
  name: string;
  source: string;
  status: "ready" | "missing" | "launch" | "network" | "auth" | "timeout" | "handshake" | "unsupported" | "server";
  elapsedMs: number;
}

export type McpHealthAction = "repairPaths" | "removeT3Legacy";

export interface McpHealthReport {
  rows: {
    name: string;
    source: string;
    enabled: boolean;
    ccEnabled: boolean | null;
    issues: string[];
    action: McpHealthAction | null;
  }[];
  warnings: string[];
  pathChanges: number;
  applied: number;
}

export interface CodexMcpServerDetail {
  name: string;
  transport: string;
  command: string | null;
  args: string[];
  url: string | null;
  enabled: boolean;
  hasSecrets: boolean;
  targetSummary: string;
}

export interface CodexPluginEntry {
  id: string;
  enabled: boolean;
  marketplace: string | null;
}

export interface CodexBehaviorSnapshot {
  model: string;
  sandboxMode: string;
  approvalPolicy: string;
  personality: string;
  isTrustedWorkspace: boolean;
  trustedProjectCount: number;
  configTomlPath: string;
}

export interface ProjectCodexProfile {
  projectPath: string;
  cliStatus: CodexCliStatus;
  hasAgentsMd: boolean;
  hasClaudeMd: boolean;
  hasGlobalAgentsMd: boolean;
  behavior: CodexBehaviorSnapshot;
  mcpServers: CodexMcpServerDetail[];
  projectMcpServers: CodexMcpServerDetail[];
  projectConfigPath: string;
  projectMcpGitExcluded: boolean;
  dormantCcSwitchMcps: AgySyncableClaudeMcp[];
  globalSkills: SkillItemInfo[];
  projectSkills: SkillItemInfo[];
  hooksCount: number;
  plugins: CodexPluginEntry[];
  claudeSyncableMcps: AgySyncableClaudeMcp[];
}

export interface CodexTrustReport {
  addedCount: number;
  alreadyTrustedCount: number;
  configPath: string;
  message: string;
}

export interface CodexTrustOverview {
  managedTotal: number;
  managedTrustedCount: number;
  managedUntrustedCount: number;
  configPath: string;
}

export interface PluginMarketplaceUpdateItem {
  name: string;
  repo: string | null;
  branch: string | null;
  localSha: string | null;
  remoteSha: string | null;
  lastUpdated: string | null;
  status: "outdated" | "up_to_date" | "error";
  detail: string | null;
  repoUrl: string | null;
}

export interface PluginUpdateItem {
  id: string;
  name: string;
  marketplace: string;
  installedVersion: string | null;
  installedSha: string | null;
  latestSha: string | null;
  lastUpdated: string | null;
  status: "outdated" | "up_to_date" | "unknown";
  detail: string | null;
  repoUrl: string | null;
}

export interface McpUpdateItem {
  name: string;
  engines: string[];
  sourceKind:
    | "npm"
    | "pypi"
    | "git"
    | "github_release"
    | "remote"
    | "dynamic"
    | "manual";
  packageName: string | null;
  currentVersion: string | null;
  latestVersion: string | null;
  status:
    | "outdated"
    | "up_to_date"
    | "remote_managed"
    | "dynamic"
    | "manual"
    | "error";
  upgradeCommand: string | null;
  releaseUrl: string | null;
  detail: string | null;
}

export interface SkillRepoUpdateItem {
  repo: string;
  branch: string | null;
  skillNames: string[];
  localSyncedAt: string | null;
  latestCommitSha: string | null;
  latestCommitAt: string | null;
  latestCommitMessage: string | null;
  status: "outdated" | "up_to_date" | "unknown" | "error";
  repoUrl: string;
  commitsUrl: string;
  detail: string | null;
}

export interface AiUpdateRadarReport {
  checkedAt: string;
  fromCache: boolean;
  durationMs: number;
  totalOutdated: number;
  pluginsOutdated: number;
  mcpsOutdated: number;
  skillsOutdated: number;
  marketplaces: PluginMarketplaceUpdateItem[];
  plugins: PluginUpdateItem[];
  mcps: McpUpdateItem[];
  skills: SkillRepoUpdateItem[];
  localOnlySkillsCount: number;
  warnings: string[];
}

export interface PluginUpdateExecResult {
  ok: boolean;
  target: string;
  command: string;
  stdout: string;
  stderr: string;
  message: string;
}

export interface GlobalSkillInventoryItem {
  name: string;
  description: string | null;
  directory: string;
  repo: string | null;
  branch: string | null;
  enabledEngines: string[];
  localSyncedAt: string | null;
}

export interface GlobalAiAssetsInventory {
  marketplaces: PluginMarketplaceUpdateItem[];
  plugins: PluginUpdateItem[];
  mcps: McpUpdateItem[];
  skills: GlobalSkillInventoryItem[];
  totalSkills: number;
  repoBackedSkillsCount: number;
  localOnlySkillsCount: number;
  engineSkillCounts: Record<string, number>;
  cachedRadar: AiUpdateRadarReport | null;
}

export type ProjectValueTier = "core" | "utility" | "milestone" | "experimental";

export type ProjectRankingLens =
  | "value"
  | "potential"
  | "archived"
  | "roi"
  | "burn"
  | "health"
  | "risk";

export type SessionRankingLens = "burn" | "discipline" | "bloat" | "activity";

export type GroupRankingLens = "burn" | "roi" | "value" | "health";

export interface GroupChampionItem {
  projectId: string;
  projectName: string;
  stage: LifecycleStage;
  score: number;
  grade: string;
  metricLabel: string;
  periodTokens: number;
}

export interface GroupRankRecord {
  groupKey: string;
  groupLabel: string;
  projectCount: number;
  activeCount: number;
  standbyCount: number;
  archivedCount: number;
  otherCount: number;
  totalTokens: number;
  prevTotalTokens: number | null;
  tokenDeltaPct: number | null;
  burnSharePct: number;
  totalSessions: number;
  totalCommits: number;
  totalCompletedChanges: number;
  totalProgress: number;
  avgValueScore: number;
  highValueCount: number;
  avgRoiScore: number;
  avgHealthScore: number;
  highRiskCount: number;
  champions: GroupChampionItem[];
}

export interface RankingsRequest {
  days?: number | null;
  startDate?: string | null;
  endDate?: string | null;
  t3HomeOverride?: string | null;
  sessionLimit?: number | null;
}

export interface ScoreFactor {
  key: string;
  label: string;
  points: number;
  maxPoints: number;
  detail: string;
  tone: "positive" | "neutral" | "warning" | "negative" | string;
}

export interface LensScore {
  score: number;
  grade: string;
  verdict: string;
  factors: ScoreFactor[];
}

export interface SessionDrilldownItem {
  id: string;
  engine: AiEngine | string;
  title: string;
  metricTokens: number;
  isContextWindowOnly: boolean;
  activityUnits: number;
  cacheHitRate: number | null;
  isArchived: boolean;
  isPinned: boolean;
  isGem: boolean;
  lastActiveTs: number;
  sessionId: string | null;
  t3ThreadId: string | null;
  projectPath: string | null;
  contextStatus: string | null;
}

export interface ProjectRankRecord {
  projectId: string;
  projectName: string;
  projectPath: string;
  stage: LifecycleStage;
  effectiveKind: ProjectKind;
  priority: Priority;
  isPinned: boolean;
  isHidden: boolean;
  isMissing: boolean;
  valueTier: ProjectValueTier | null;
  groupName: string | null;
  currentFocus: string;
  hasCompanionCli: boolean;
  companionCliCommand: string | null;

  periodTokens: number;
  periodBilledTokens: number;
  periodClaudeTokens: number;
  periodCodexTokens: number;
  periodAgyTokens?: number;
  periodMessages: number;
  periodCompletedChanges: number;
  periodCommits: number;
  periodProgress: number;
  periodOutputScore: number;
  tokensPerOutput: number | null;
  avgCacheHitRate: number | null;
  burnSharePct: number;
  prevPeriodTokens?: number | null;
  tokenDeltaPct?: number | null;
  isNewInPeriod?: boolean;

  lifetimeDoneChanges: number;
  lifetimeOpenChanges: number;
  lifetimeInProgressChanges: number;
  lifetimeDroppedChanges: number;
  highPriorityOpen: number;
  lifetimeProgress: number;
  totalCommits: number;
  releaseArtifactCount: number;
  latestTag: string | null;

  sessionCountInRange: number;
  claudeSessionsInRange: number;
  codexSessionsInRange: number;
  t3SessionsInRange: number;
  agySessionsInRange: number;
  orcaSessionsInRange?: number;
  enginesWithData: string[];
  tokenCoverageIncomplete: boolean;
  idleDays: number | null;
  lastActiveTs: number | null;

  potentialEligible: boolean;
  potentialSignals: number;
  value: LensScore;
  potential: LensScore;
  archivedRetro: LensScore;
  roi: LensScore;
  health: LensScore;
  risk: LensScore;

  topSessions: SessionDrilldownItem[];
}

export interface SessionRankRecord {
  id: string;
  engine: AiEngine | string;
  title: string;
  projectId: string | null;
  projectName: string;
  projectPath: string | null;
  isUnassigned: boolean;
  metricTokens: number;
  isContextWindowOnly: boolean;
  billedTokens: number | null;
  cacheHitRate: number | null;
  messages: number;
  activityUnits: number;
  activityUnitLabel: string;
  lastActiveTs: number;
  isArchived: boolean;
  isSettled: boolean;
  isPinned: boolean;
  hasNote: boolean;
  notePreview: string | null;
  isGem: boolean;
  contextStatus: string | null;
  provider: string | null;
  model: string | null;
  sessionId: string | null;
  t3ThreadId: string | null;
  burnSharePct: number;
  discipline: LensScore;
  bloat: LensScore;
}

export interface UnassignedBurnBucket {
  cwd: string | null;
  folderName: string;
  totalTokens: number;
  sessionCount: number;
  engines: string[];
}

export interface RankingsSummary {
  totalProjects: number;
  archivedProjects: number;
  potentialCandidates: number;
  highRiskProjects: number;
  totalTokensInRange: number;
  totalClaudeTokens: number;
  totalCodexTokens: number;
  totalAgyTokens?: number;
  activeProjectsTokens?: number;
  archivedProjectsTokens?: number;
  unassignedTokens?: number;
  unassignedBuckets?: UnassignedBurnBucket[];
  totalSessionsInRange: number;
  archivedSessionsInRange: number;
  gemSessionsInRange: number;
  bloatedSessionsInRange: number;
}

export interface RankingsSnapshot {
  startDate: string;
  endDate: string;
  isAllTime: boolean;
  spanDays: number;
  generatedAt: string;
  elapsedMs: number;
  telemetryEpoch?: number;
  summary: RankingsSummary;
  projects: ProjectRankRecord[];
  sessions: SessionRankRecord[];
}

export interface TelemetrySourceReport {
  status: "ok" | "missing" | "stale" | "failed" | string;
  detail?: string | null;
  staleSinceTs?: number | null;
}

export interface TelemetryStatus {
  epoch: number;
  schemaVersion: string;
  watcherActive: boolean;
  gitReposIndexed: number;
  gitCommitsIndexed: number;
  claudeFilesIndexed: number;
  claudeDailyRows: number;
  t3ThreadsIndexed: number;
  codexSessionsIndexed: number;
  agySessionsIndexed: number;
  orcaSessionsIndexed?: number;
  ccSwitchHourlyRows: number;
  estimatedBytes: number;
  sourceStatuses?: Record<string, TelemetrySourceReport>;
}

export interface RetroFlagItem {
  id: string;
  projectId?: string | null;
  projectName?: string | null;
  text: string;
  done: boolean;
  doneAt?: string | null;
}

export interface RetroArchiveRecord {
  id: string;
  title: string;
  startDate: string;
  endDate: string;
  mode: "workload" | "briefing" | "audit" | string;
  markdown: string;
  flags: RetroFlagItem[];
  createdAt: string;
  updatedAt: string;
}

export interface SaveRetroArchiveInput {
  id?: string | null;
  title: string;
  startDate: string;
  endDate: string;
  mode: string;
  markdown: string;
  flags: RetroFlagItem[];
}


export interface ArchiveSessionKey { engine: AiEngine; id: string }
export interface ArchiveRequest {
  archive: boolean;
  projectIds?: string[];
  sessions?: ArchiveSessionKey[];
  exact?: boolean;
  staleDays?: number;
  sessionsOnly?: boolean;
  dryRun?: boolean;
  restoreStage?: LifecycleStage;
}
export interface ArchiveActionReport {
  t3ProjectIds: string[];
  archive: boolean;
  projectIds: string[];
  sessions: ArchiveSessionKey[];
  skippedRunning: number;
  skippedProtected: number;
  t3OfflinePending: boolean;
  errors: string[];
}

export type ShowcaseCategory =
  | "desktop"
  | "cli"
  | "skill"
  | "office"
  | "web"
  | "automation"
  | "knowledge";

export type ShowcaseInclusion = "auto" | "include" | "exclude";
export type ShowcaseItemKind = "project" | "cli" | "skill";

export interface ShowcaseRequest {
  days?: number;
  startDate?: string;
  endDate?: string;
  includeCoverData?: boolean;
  forceRefresh?: boolean;
}

export interface ShowcaseOverrideRecord {
  itemKey: string;
  itemKind: ShowcaseItemKind;
  inclusion: ShowcaseInclusion;
  isFlagship: boolean;
  category: ShowcaseCategory | null;
  pitch: string | null;
  highlights: string[];
  coverImage: string | null;
  displayNameOverride: string | null;
  groupOverride: string | null;
  updatedAt: string;
}

export interface UpsertShowcaseOverrideInput {
  itemKey: string;
  itemKind: ShowcaseItemKind;
  inclusion?: ShowcaseInclusion;
  isFlagship?: boolean;
  category?: ShowcaseCategory | null;
  pitch?: string | null;
  highlights?: string[];
  displayNameOverride?: string | null;
  groupOverride?: string | null;
}

export interface ShowcaseMilestoneRecord {
  id: string;
  itemKey: string;
  date: string;
  version: string | null;
  title: string;
  detail: string | null;
  createdAt: string;
}

export interface AddShowcaseMilestoneInput {
  itemKey: string;
  date: string;
  version?: string | null;
  title: string;
  detail?: string | null;
}

export interface ShowcaseArtifactSummary {
  name: string;
  parsedVersion: string | null;
  sizeBytes: number;
  modifiedTs: number | null;
  relativePath: string;
  fullPath: string;
}

export interface ShowcaseItem {
  itemKey: string;
  itemKind: ShowcaseItemKind;
  projectId: string | null;
  cliCommand: string | null;
  skillName: string | null;
  title: string;
  groupName: string | null;
  stage: LifecycleStage | null;
  valueTier: ProjectValueTier | null;
  inclusion: ShowcaseInclusion;
  autoQualified: boolean;
  autoQualifyReasons: string[];
  isIncluded: boolean;
  isFlagship: boolean;
  isNonWorkGroup: boolean;
  category: ShowcaseCategory;
  inferredCategory: ShowcaseCategory;
  categoryOverridden: boolean;
  pitch: string;
  autoPitch: string | null;
  pitchSource:
    | "manual"
    | "package_json"
    | "cargo_toml"
    | "pyproject"
    | "readme"
    | "skill_md"
    | "focus"
    | "none";
  highlights: string[];
  coverImage: string | null;
  coverDataUrl: string | null;
  latestVersion: string | null;
  releaseArtifactCount: number;
  artifacts: ShowcaseArtifactSummary[];
  hasCompanionCli: boolean;
  companionCliCommand: string | null;
  companionCliMaturity: number | null;
  pairedSkillName: string | null;
  skillCount: number;
  githubUrl: string | null;
  deliveryDirPath: string | null;
  projectPath: string | null;
  installCommand: string | null;
  runCommand: string | null;
  maturityScore: number;
  maturityGrade: string;
  maturityFactors: ScoreFactor[];
  totalCommits: number;
  lifetimeDoneChanges: number;
  lifetimeProgress: number;
  periodCommits: number;
  periodCompletedChanges: number;
  periodProgress: number;
  isNewInPeriod: boolean;
  hasReleaseInPeriod: boolean;
  hasIterationInPeriod: boolean;
  lastShippedTs: number | null;
  firstSeenTs: number | null;
  tagCount: number;
}

export interface ShipLogEvent {
  id: string;
  itemKey: string;
  itemTitle: string;
  itemKind: ShowcaseItemKind;
  category: ShowcaseCategory;
  groupName: string | null;
  date: string;
  ts: number;
  eventKind: "tag" | "artifact" | "launch" | "manual";
  version: string | null;
  title: string;
  detail: string | null;
  isInPeriod: boolean;
  milestoneId: string | null;
}

export interface StandaloneSkillCandidate {
  skillName: string;
  skillPath: string;
  summary: string | null;
  customTags: string[];
  isLocalOnly: boolean;
  alreadyIncluded: boolean;
  pairedWithProject: boolean;
  engineCount: number;
}

export interface ShowcaseSummary {
  totalIncluded: number;
  flagshipCount: number;
  newInPeriodCount: number;
  upgradedInPeriodCount: number;
  excludedCount: number;
  candidateCount: number;
  withArtifactCount: number;
  withCliCount: number;
  withSkillCount: number;
  totalMilestones: number;
  byCategory: Record<string, number>;
  byKind: Record<string, number>;
}

export interface ShowcaseSnapshot {
  startDate: string;
  endDate: string;
  isAllTime: boolean;
  generatedAt: string;
  elapsedMs: number;
  summary: ShowcaseSummary;
  items: ShowcaseItem[];
  shipLog: ShipLogEvent[];
  skillCandidates: StandaloneSkillCandidate[];
}

// --- Unified Global AI Asset Governance (Skills & MCP) ---

export interface AssetEngineFlags {
  claude: boolean;
  codex: boolean;
  agy: boolean;
  gemini: boolean;
}

export interface AssetEnginePatch {
  claude?: boolean | null;
  codex?: boolean | null;
  agy?: boolean | null;
  gemini?: boolean | null;
}

export interface AssetUsageMetric {
  invokeCount: number;
  mentionCount: number;
  sessionCount: number;
  lastUsedAt: string | null;
  scannedAt: string;
}

export interface GovernedSkillItem {
  dirName: string;
  name: string;
  description: string;
  repo: string | null;
  branch: string | null;
  autoCategory: SkillAutoCategory;
  effectiveCategory: SkillAutoCategory;
  categoryOverridden: boolean;
  customTags: string[];
  ccSwitchEnabled: AssetEngineFlags;
  liveEnabled: AssetEngineFlags;
  agyExcluded: boolean;
  agyGhostLoaded: boolean;
  inCcSwitchDb: boolean;
  diskBytes: number;
  fileCount: number;
  estimatedTokens: number;
  usage: AssetUsageMetric | null;
  signals: string[];
  missingDeps: string[];
  localSyncedAt: string | null;
  entryPath: string;
}

export interface GovernedMcpItem {
  name: string;
  description: string;
  sourceKind: string;
  transport: string;
  targetSummary: string;
  autoCategory: SkillAutoCategory;
  effectiveCategory: SkillAutoCategory;
  categoryOverridden: boolean;
  customTags: string[];
  ccSwitchEnabled: AssetEngineFlags;
  liveEnabled: AssetEngineFlags;
  inCcSwitchDb: boolean;
  estimatedTokens: number;
  usage: AssetUsageMetric | null;
  signals: string[];
  possibleDuplicateOf: string | null;
}

export interface AssetTrashItem {
  id: string;
  assetKind: "skill" | "mcp" | string;
  assetId: string;
  displayName: string;
  category: string | null;
  originalPath: string | null;
  trashPath: string | null;
  sizeBytes: number;
  deletedAt: string;
}

export interface AssetGovernanceSummary {
  skillsTotal: number;
  skillsActive: number;
  skillsAllDisabled: number;
  skillsZeroUsage: number;
  skillsAgyGhost: number;
  skillsActiveTokens: number;
  skillsTotalBytes: number;
  mcpsTotal: number;
  mcpsActive: number;
  mcpsAllDisabled: number;
  mcpsZeroUsage: number;
  mcpsActiveTokens: number;
  trashCount: number;
}

export interface AssetGovernanceSnapshot {
  skills: GovernedSkillItem[];
  mcps: GovernedMcpItem[];
  trash: AssetTrashItem[];
  lastUsageScanAt: string | null;
  summary: AssetGovernanceSummary;
}

export interface AssetActionReport {
  ok: boolean;
  affectedCount: number;
  skippedCount: number;
  warnings: string[];
  message: string;
}

// --- Extensible Local Bookmarks (Favorites) ---

export type BookmarkEntityKind = "session" | "project" | "showcase" | "skill" | string;

export interface BookmarkRecord {
  id: string;
  entityKind: BookmarkEntityKind;
  entityKey: string;
  engine: string | null;
  rawId: string | null;
  titleSnapshot: string;
  subtitleSnapshot: string | null;
  projectId: string | null;
  projectName: string | null;
  projectPath: string | null;
  sourceUpdatedAt: string | null;
  note: string | null;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface UpsertBookmarkInput {
  entityKind: BookmarkEntityKind;
  entityKey: string;
  engine?: string | null;
  rawId?: string | null;
  titleSnapshot?: string;
  subtitleSnapshot?: string | null;
  projectId?: string | null;
  projectName?: string | null;
  projectPath?: string | null;
  sourceUpdatedAt?: string | null;
  note?: string | null;
  tags?: string[];
}

// --- Orca Multi-Agent Workbench Integration (Phase 1) ---

export interface OrcaCliStatus {
  available: boolean;
  online: boolean;
  resolvedPath: string | null;
  source: "env" | "override" | "path" | "default_install" | "missing" | string;
  runtimeId: string | null;
  appRunning: boolean;
  graphState: string | null;
  error: string | null;
  backoffUntilTs: number | null;
}

export interface OrcaInstalledAgent {
  id: string;
  name: string;
  isDefault: boolean;
}

export interface OrcaRepoEntry {
  id: string;
  path: string;
  displayName: string;
  kind: string;
  isHidden?: boolean;
  hiddenAt?: number | null;
}

export interface OrcaSubagentNode {
  unread?: boolean;
  id: string;
  title: string;
  state: "working" | "blocked" | "waiting" | "done" | string;
  outcome?: string | null;
  agentType?: string | null;
  toolName?: string | null;
  updatedTs?: number;
}

export interface OrcaWorktreeEntry {
  worktreeId: string;
  repoId: string;
  repoName: string;
  repoPath: string | null;
  path: string;
  displayName: string;
  branch: string | null;
  workspaceKind: string;
  botName?: string | null;
  isBotHome?: boolean;
  parentWorktreeId?: string | null;
  childWorktreeIds?: string[];
  isMainWorktree: boolean;
  isArchived: boolean;
  isPinned: boolean;
  isActive: boolean;
  unread: boolean;
  workspaceStatus: string | null;
  liveTerminalCount: number;
  lastActivityTs: number;
  agentCount: number;
}

export interface OrcaAgentSession {
  orcaSessionId: string;
  kind: "chat" | "terminal" | string;
  subAgent: string;
  state: "working" | "blocked" | "waiting" | "done" | string;
  outcome: string | null;
  unread: boolean;
  isPinned: boolean;
  isArchived: boolean;
  isWorktreeArchived: boolean;
  isLocalArchived: boolean;
  title: string;
  prompt: string;
  lastAssistantMessage: string;
  worktreeId: string;
  worktreePath: string;
  worktreeName: string;
  workspaceKind: string;
  botName?: string | null;
  isBotHome?: boolean;
  isMainWorktree: boolean;
  repoId: string;
  repoName: string;
  repoPath: string | null;
  branch: string | null;
  paneKey: string | null;
  parentPaneKey?: string | null;
  foldedChild?: boolean;
  unlisted?: boolean;
  interrupted?: boolean;
  stateStartedAt?: string | null;
  toolName?: string | null;
  botLatestRequest?: string | null;
  taskTitle?: string | null;
  terminalHandle: string | null;
  hostId: string;
  updatedTs: number;
  lastSeenTs: number;
  projectId: string | null;
  projectName: string | null;
  projectPath: string | null;
  cachedExcerpt: string | null;
  children?: OrcaSubagentNode[];
}

export interface OrcaMainWorktreeFingerprint {
  orcaSessionId: string;
  normalizedCwd: string;
  subAgent: string;
  title: string;
  prompt: string;
  updatedTs: number;
  isWorking?: boolean;
}

export interface OrcaOverview {
  cliAvailable: boolean;
  resolvedCliPath: string | null;
  online: boolean;
  fromCache: boolean;
  staleSinceTs: number | null;
  error: string | null;
  repos: OrcaRepoEntry[];
  worktrees: OrcaWorktreeEntry[];
  sessions: OrcaAgentSession[];
  linkedWorktreePaths: string[];
  mainWorktreeFingerprints: OrcaMainWorktreeFingerprint[];
}

export interface OrcaFloatingBallSession {
  children?: OrcaFloatingBallSession[];
  inlineParentId?: string | null;
  orcaSessionId: string;
  kind: string;
  subAgent: string;
  state: string;
  outcome: string | null;
  unread: boolean;
  title: string;
  preview: string;
  worktreeId: string;
  worktreePath: string;
  workspaceKind: string;
  botName?: string | null;
  isMainWorktree: boolean;
  repoName: string;
  projectId: string | null;
  projectName: string | null;
  projectPath: string | null;
  branch: string | null;
  terminalHandle: string | null;
  updatedTs: number;
  startedAt?: string | null;
  isStickyIssue?: boolean;
  needsReply?: boolean;
  activeSubagentCount?: number;
  activeSubagentTitle?: string | null;
  failedSubagentTitle?: string | null;
  toolName?: string | null;
}

export interface OrcaFloatingBallSnapshot {
  online: boolean;
  fromCache: boolean;
  liveCount: number;
  workingCount: number;
  waitingCount: number;
  blockedCount: number;
  unreadCount: number;
  sessions: OrcaFloatingBallSession[];
  linkedWorktreePaths: string[];
  mainWorktreeFingerprints: OrcaMainWorktreeFingerprint[];
}

export interface OrcaTranscriptMessage {
  kind: string;
  role: string;
  text: string;
}

export interface OrcaAgentTranscript {
  orcaSessionId: string;
  kind: string;
  subAgent: string;
  state: string | null;
  limited: boolean;
  online: boolean;
  messages: OrcaTranscriptMessage[];
  fallbackExcerpt: string | null;
}

export interface OrcaSendResult {
  ok: boolean;
  orcaSessionId: string;
  requestId: string | null;
  status: string | null;
  detail: string | null;
}

export interface OrcaLaunchRequest {
  projectPath: string;
  prompt?: string | null;
  agent?: string | null;
  model?: string | null;
  effort?: string | null;
  surface?: "" | "chat" | "terminal" | null;
  worktreeSelector?: string | null;
  focus?: boolean;
}

export interface OrcaLaunchResult {
  ok: boolean;
  repoAdded: boolean;
  outcomeKind: string | null;
  handle: string | null;
  orcaSessionId: string | null;
  detail: string | null;
}

export interface OrcaFocusRequest {
  orcaSessionId?: string | null;
  kind?: string | null;
  worktreeId?: string | null;
  worktreePath?: string | null;
  workspaceKind?: string | null;
  botName?: string | null;
  terminalHandle?: string | null;
  sessionTitle?: string | null;
}

export interface OrcaFocusResult {
  ok: boolean;
  windowFocused: boolean;
  navigated: boolean;
  detail: string | null;
}

export interface OrcaSearchHit {
  orcaSessionId: string | null;
  nativeSessionId: string;
  subAgent: string;
  title: string;
  cwd: string | null;
  branch: string | null;
  snippet: string;
  role: string | null;
  updatedTs: number;
  score: number;
  worktreeId: string | null;
}

export interface OrcaSearchResult {
  online: boolean;
  indexEnabled: boolean;
  phase: string | null;
  hits: OrcaSearchHit[];
  error: string | null;
}

export interface OrcaSyncProjectsRequest {
  projectIds?: string[];
  stage?: string | null;
  groups?: string[];
  syncVisibility?: boolean;
  dryRun?: boolean;
}

export interface OrcaSyncProjectsReport {
  aiPmUpdated?: number;
  ok: boolean;
  dryRun: boolean;
  online: boolean;
  totalCandidates: number;
  added: string[];
  hidden: string[];
  unhidden: string[];
  skippedExisting: string[];
  skippedMissing: string[];
  failed: string[];
  message: string;
}

export interface OrcaCleanupRules {
  botWorkspaces: boolean;
  merged: boolean;
  unchanged: boolean;
  unchangedAfterDays: number;
  inactive: boolean;
  inactiveAfterDays: number;
  automationRuns: boolean;
  orchestrationWorkers: boolean;
  keepWhen: string;
}

export interface OrcaCleanupPreviewRow {
  worktreeId: string;
  repoName: string;
  displayName: string;
  branch: string | null;
  path: string;
  action: string;
  cause: string;
}

export interface OrcaCleanupPreview {
  online: boolean;
  evaluatedAt: number;
  removableCount: number;
  keptCount: number;
  rows: OrcaCleanupPreviewRow[];
  error: string | null;
}

export interface OrcaCleanupRunResult {
  ok: boolean;
  removed: string[];
  kept: string[];
  failed: string[];
  message: string;
}

export interface OrcaRateLimitWindow {
  usedPercent: number;
  windowMinutes: number;
  resetsAt: number | null;
  resetDescription: string | null;
}

export interface OrcaRateLimitBucket {
  id: string;
  name: string;
  group: string;
  usedPercent: number;
  windowMinutes: number;
  resetsAt: number | null;
}

export interface OrcaProviderRateLimit {
  provider: string;
  status: string;
  planType: string | null;
  accountEmail: string | null;
  session: OrcaRateLimitWindow | null;
  weekly: OrcaRateLimitWindow | null;
  buckets: OrcaRateLimitBucket[];
  error: string | null;
}

export interface OrcaRateLimitsSnapshot {
  online: boolean;
  fromCache: boolean;
  updatedTs: number;
  providers: OrcaProviderRateLimit[];
  error: string | null;
}

interface RadarNativeSession {
  id: string;
  sessionId: string | null;
  shortId: string;
  name: string | null;
  cwd: string | null;
  state: string;
  isLive: boolean;
  isUnread: boolean;
  updatedAt: string | null;
}

export interface EngineRadarSnapshot {
  revision: number;
  claude: RadarNativeSession[];
  agy: RadarNativeSession[];
  hiddenCount: number;
  globalHiddenCount: number;
  t3: T3FloatingBallSnapshot | null;
  orca: OrcaFloatingBallSnapshot | null;
  codex: CodexFloatingBallSession[];
}

export type AgentTreeNodeKind = "project" | "worktree" | "agent" | "subagent";

export type AgentTreeStatus =
  | "running"
  | "blocked"
  | "live"
  | "failed"
  | "idle"
  | "archived";

export interface AgentTreeStats {
  projectCount: number;
  worktreeCount: number;
  agentCount: number;
  subagentCount: number;
  totalNodes: number;
  runningCount: number;
  blockedCount: number;
  unreadCount: number;
  failedCount: number;
}

export interface AgentTreeNode {
  id: string;
  kind: AgentTreeNodeKind;
  engine: AiEngine | null;
  subEngine: string | null;
  title: string;
  subtitle: string | null;
  roleLabel: string | null;
  status: AgentTreeStatus;
  unread: boolean;
  isPinned: boolean;
  isOrphan: boolean;
  updatedTs: number;
  model: string | null;
  toolName: string | null;
  tokensUsed: number | null;
  contextMaxTokens: number | null;
  preview: string | null;
  projectId: string | null;
  projectName: string | null;
  projectPath: string | null;
  projectStage: string | null;
  projectFocus: string | null;
  worktreeId: string | null;
  worktreePath: string | null;
  branch: string | null;
  isMainWorktree: boolean | null;
  botName: string | null;
  rawSessionId: string | null;
  claudeJobId: string | null;
  t3ThreadId: string | null;
  codexRolloutPath: string | null;
  orcaSessionId: string | null;
  orcaKind: string | null;
  orcaWorkspaceKind: string | null;
  orcaTerminalHandle: string | null;
  orcaOnline: boolean | null;
  descendantRunning: number;
  descendantBlocked: number;
  descendantUnread: number;
  descendantFailed: number;
  descendantTotal: number;
  children: AgentTreeNode[];
}

export interface AgentTreeSnapshot {
  generatedAt: number;
  windowHours: number | null;
  orcaOnline: boolean;
  orcaFromCache: boolean;
  orcaStaleSinceTs: number | null;
  roots: AgentTreeNode[];
  stats: AgentTreeStats;
}
