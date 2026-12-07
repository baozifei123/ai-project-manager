export type LifecycleStage =
  | "inbox"
  | "idea"
  | "active"
  | "maintained"
  | "paused"
  | "archived";

export type ProjectKind = "dev" | "general";

export type ChangeKind = "feature" | "bug" | "polish" | "chore";
export type Priority = "high" | "medium" | "low";
export type ChangeStatus = "open" | "in_progress" | "done" | "dropped";

export type GitState = "none" | "clean" | "dirty";
export type CodeGraphState = "missing" | "indexed" | "stale" | "indexed_no_git";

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

export type AiEngine = "claude" | "agy";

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
  effectiveSource?: "local" | "shared" | "global" | "default";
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
  section: "mcp" | "skill" | "plugin" | "behavior";
  target: string;
  before: string;
  after: string;
  action: "set" | "clear";
}

export interface PresetApplyPreview {
  presetId: string;
  presetName: string;
  writeScope: "local" | "shared";
  alignMode: "merge" | "align";
  diffs: PresetDiffItem[];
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

export interface SelfMcpStatus {
  serverName: string;
  binaryPath: string;
  binaryExists: boolean;
  dbPath: string;
  registered: boolean;
  registeredCommand: string | null;
  agyRegistered?: boolean;
  agyRegisteredCommand?: string | null;
  agyConfigPath?: string;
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
  completedChanges: string[];
  progressEntries: string[];
  commitCount: number;
  commitSubjects: string[];
  tokenTotal?: number;
  tokenBilled?: number;
  tokenMessages?: number;
}

export interface PeriodReport {
  days: number;
  sinceDate: string;
  untilDate: string;
  activeProjectCount: number;
  totalCompletedChanges: number;
  totalProgressEntries: number;
  totalCommits: number;
  totalTokens?: number;
  totalBilledTokens?: number;
  totalTokenMessages?: number;
  tokenCacheHitRate?: number | null;
  projects: PeriodReportProjectItem[];
  markdown: string;
}

export interface TokenCacheStats {
  rangeEntryCount: number;
  rangeBytes: number;
  legacyEntryCount: number;
  legacyBytes: number;
}

export interface DailyTokenUsage {
  date: string;
  totalTokens: number;
  billedTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  messages: number;
}

export interface ProjectTokenRank {
  projectId: string | null;
  projectName: string;
  projectPath: string | null;
  totalTokens: number;
  billedTokens: number;
  messages: number;
}

export interface TokenUsageOverview {
  days: DailyTokenUsage[];
  todayTokens: number;
  todayBilledTokens: number;
  last7dTokens: number;
  last7dBilledTokens: number;
  last30dTokens: number;
  last30dBilledTokens: number;
  cacheHitRate: number;
  activeDays30d: number;
  topProjects7d: ProjectTokenRank[];
  scannedFiles: number;
  parsedFiles: number;
  elapsedMs: number;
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

export interface ProjectDetail {
  view: ProjectView;
  progressEntries: ProgressEntry[];
  changeItems: ChangeItem[];
  detectedCommands: RunbookCommand[];
}

export type VisualPreset = "neutral" | "paper" | "obsidian";

export type FloatingBallDisplayMode = "hover" | "active" | "always";

export interface AutostartStatus {
  enabled: boolean;
  silentLaunch: boolean;
  batterySafe: boolean;
  pointsToCurrentExe: boolean;
  taskName: string;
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
  floatingBallEnabled?: boolean;
  floatingBallDisplayMode?: FloatingBallDisplayMode;
  floatingBallMaxItems?: number;
  autoTrustManagedProjects?: boolean;
  visualPreset?: VisualPreset;
  extraSkillDirs?: string[];
  defaultAiEngine?: AiEngine;
  agyDefaultMode?: "" | "auto" | "accept-edits" | "plan";
  agyDefaultModel?: string;
  agyDefaultEffort?: "" | "low" | "medium" | "high" | "xhigh" | "max";
  agyBgPermissionMode?: "auto" | "skip-permissions" | "default";
  includeAgyDesktopSessions?: boolean;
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

export interface SessionSearchResponse {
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

export interface RemoteBotConfig {
  feishuEnabled: boolean;
  feishuAppId: string;
  feishuAppSecret: string;
  feishuDomain: "feishu" | "lark";
  feishuBoundOpenId: string;
  feishuBoundChatId: string;
  webhookEnabled: boolean;
  webhookUrl: string;
  notifyOnBlocked: boolean;
  notifyOnCompleted: boolean;
}

export interface RemoteBotStatus {
  feishuConnected: boolean;
  feishuState: "disabled" | "connecting" | "connected" | "reconnecting" | "error" | string;
  feishuLastError: string | null;
  feishuBoundOpenId: string;
  feishuBoundChatId: string;
  lastEventAt: string | null;
  lastPushAt: string | null;
  sentCount: number;
  receivedCount: number;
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
}

export interface AgyPluginItem {
  name: string;
  version: string | null;
  description: string;
  enabled: boolean;
  scope: string;
}

export interface ProjectAgyProfile {
  projectPath: string;
  cliStatus: AgyCliStatus;
  hasGeminiMd: boolean;
  hasAgentsMd: boolean;
  hasAgentsDir: boolean;
  projectSkills: SkillItemInfo[];
  globalSkills: SkillItemInfo[];
  projectMcpServers: McpServerView[];
  globalMcpServers: McpServerView[];
  rules: AgyRuleFileInfo[];
  plugins: AgyPluginItem[];
  claudeSyncableSkillsCount: number;
  claudeSyncableMcpCount: number;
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
      "bg-slate-500/12 text-slate-600 dark:text-slate-300 border-slate-500/25",
    selectClass:
      "border-slate-400/35 bg-slate-500/10 text-slate-700 dark:text-slate-200",
    topBarClass: "bg-slate-400",
  },
  idea: {
    label: "构思中",
    shortLabel: "构思",
    dotClass: "bg-violet-500",
    badgeClass:
      "bg-violet-500/12 text-violet-700 dark:text-violet-300 border-violet-500/30",
    selectClass:
      "border-violet-500/35 bg-violet-500/12 text-violet-700 dark:text-violet-300",
    topBarClass: "bg-violet-500",
  },
  active: {
    label: "进行中",
    shortLabel: "进行中",
    dotClass: "bg-emerald-500",
    badgeClass:
      "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/30",
    selectClass:
      "border-emerald-500/40 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
    topBarClass: "bg-emerald-500",
  },
  maintained: {
    label: "维护中",
    shortLabel: "维护",
    dotClass: "bg-sky-500",
    badgeClass:
      "bg-sky-500/12 text-sky-700 dark:text-sky-300 border-sky-500/30",
    selectClass:
      "border-sky-500/35 bg-sky-500/12 text-sky-700 dark:text-sky-300",
    topBarClass: "bg-sky-500",
  },
  paused: {
    label: "已暂停",
    shortLabel: "暂停",
    dotClass: "bg-amber-500",
    badgeClass:
      "bg-amber-500/12 text-amber-700 dark:text-amber-300 border-amber-500/30",
    selectClass:
      "border-amber-500/40 bg-amber-500/12 text-amber-700 dark:text-amber-300",
    topBarClass: "bg-amber-500",
  },
  archived: {
    label: "已归档",
    shortLabel: "归档",
    dotClass: "bg-zinc-400",
    badgeClass:
      "bg-zinc-500/12 text-zinc-600 dark:text-zinc-400 border-zinc-500/20",
    selectClass:
      "border-zinc-400/30 bg-zinc-500/10 text-zinc-500 dark:text-zinc-400",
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
      "bg-sky-500/12 text-sky-700 dark:text-sky-300 border-sky-500/25",
  },
  general: {
    label: "普通",
    badgeClass:
      "bg-zinc-500/10 text-zinc-600 dark:text-zinc-400 border-zinc-500/20",
  },
};

export const STAGE_ORDER: LifecycleStage[] = [
  "inbox",
  "idea",
  "active",
  "maintained",
  "paused",
  "archived",
];

export const KIND_META: Record<
  ChangeKind,
  { label: string; badgeClass: string }
> = {
  feature: {
    label: "功能",
    badgeClass:
      "bg-indigo-500/12 text-indigo-700 dark:text-indigo-300 border-indigo-500/25",
  },
  bug: {
    label: "修复",
    badgeClass:
      "bg-rose-500/12 text-rose-700 dark:text-rose-300 border-rose-500/25",
  },
  polish: {
    label: "优化",
    badgeClass:
      "bg-cyan-500/12 text-cyan-700 dark:text-cyan-300 border-cyan-500/25",
  },
  chore: {
    label: "杂项",
    badgeClass:
      "bg-zinc-500/12 text-zinc-700 dark:text-zinc-300 border-zinc-500/20",
  },
};

export const PRIORITY_META: Record<
  Priority,
  { label: string; badgeClass: string; dotClass: string }
> = {
  high: {
    label: "高",
    badgeClass:
      "bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30",
    dotClass: "bg-rose-500",
  },
  medium: {
    label: "中",
    badgeClass:
      "bg-amber-500/12 text-amber-700 dark:text-amber-300 border-amber-500/25",
    dotClass: "bg-amber-500",
  },
  low: {
    label: "低",
    badgeClass:
      "bg-zinc-500/10 text-zinc-600 dark:text-zinc-400 border-zinc-500/20",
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
      "bg-zinc-500/12 text-zinc-700 dark:text-zinc-300 border-zinc-500/25",
  },
  in_progress: {
    label: "进行中",
    badgeClass:
      "bg-blue-500/15 text-blue-700 dark:text-blue-300 border-blue-500/30",
  },
  done: {
    label: "已完成",
    badgeClass:
      "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30",
  },
  dropped: {
    label: "已取消",
    badgeClass:
      "bg-zinc-500/10 text-zinc-500 dark:text-zinc-500 border-zinc-500/20 line-through",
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
