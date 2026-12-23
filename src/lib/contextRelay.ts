import { engineDisplayName } from "./aiEngine";
import {
  PRIORITY_META,
  projectTitle,
  type AiEngine,
  type ArchiveSessionKey,
  type ChangeItem,
  type ProgressEntry,
  type ProjectView,
} from "../types";

export interface RelaySource {
  sourceEngine?: AiEngine | null;
  sourceSessionId?: string | null;
  sourceJobId?: string | null;
  sourceT3ThreadId?: string | null;
  isSourceRunning?: boolean;
}

export function relayArchiveKey(source: RelaySource | null): ArchiveSessionKey | null {
  if (!source?.sourceEngine || source.isSourceRunning) return null;
  const engine = source.sourceEngine;
  const id = engine === "t3"
    ? source.sourceT3ThreadId?.trim()
    : engine === "claude"
      ? source.sourceJobId?.trim() || source.sourceSessionId?.trim()
      : source.sourceSessionId?.trim();
  return id ? { engine, id } : null;
}

export interface ResumeContextSnapshot {
  lastStopped: string;
  lastStoppedSource: "progress" | "session" | "commit" | "none";
  workspaceState: string;
  hasDirtyWorkspace: boolean;
  nextAction: string;
  nextActionSource: "change" | "focus" | "none";
}

function clampOneLine(text: string, maxChars = 110): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean;
}

export function buildResumeContextSnapshot(params: {
  project: ProjectView;
  progressEntries: ProgressEntry[];
  openChanges: ChangeItem[];
}): ResumeContextSnapshot {
  const { project, progressEntries, openChanges } = params;

  let lastStopped = "暂无最近进展记录";
  let lastStoppedSource: ResumeContextSnapshot["lastStoppedSource"] = "none";
  const latestProgress = progressEntries[0]?.content?.trim();
  if (latestProgress) {
    lastStopped = clampOneLine(latestProgress, 96);
    lastStoppedSource = "progress";
  } else if (project.claudeActivity.lastPromptPreview?.trim()) {
    lastStopped = clampOneLine(project.claudeActivity.lastPromptPreview, 96);
    lastStoppedSource = "session";
  } else if (project.health.git.lastCommitSubject?.trim()) {
    lastStopped = clampOneLine(project.health.git.lastCommitSubject, 96);
    lastStoppedSource = "commit";
  }

  const branch = project.health.git.branch || "无 Git";
  const dirty = project.health.git.dirtyCount;
  const ahead = project.delivery.aheadCount;
  const wsParts = [branch];
  wsParts.push(dirty > 0 ? `${dirty} 处未提交改动` : "工作区干净");
  if (ahead > 0) wsParts.push(`↑${ahead} 待推送`);
  const workspaceState = wsParts.join(" · ");

  const inProg = openChanges.find((c) => c.status === "in_progress");
  const topOpen = inProg ?? openChanges[0] ?? null;
  let nextAction = "暂无待处理项，可直接下达新指令";
  let nextActionSource: ResumeContextSnapshot["nextActionSource"] = "none";
  if (topOpen) {
    nextAction = clampOneLine(topOpen.title, 96);
    nextActionSource = "change";
  } else if (project.nextChange?.title?.trim()) {
    nextAction = clampOneLine(project.nextChange.title, 96);
    nextActionSource = "change";
  } else if (project.currentFocus?.trim()) {
    nextAction = clampOneLine(project.currentFocus, 96);
    nextActionSource = "focus";
  }

  return {
    lastStopped,
    lastStoppedSource,
    workspaceState,
    hasDirtyWorkspace: dirty > 0,
    nextAction,
    nextActionSource,
  };
}

export function buildCrossEngineRelayPrompt(params: {
  project: ProjectView;
  sourceEngine?: AiEngine | null;
  targetEngine: AiEngine;
  sourceSessionTitle?: string | null;
  sourceSummary?: string | null;
  progressEntries?: ProgressEntry[];
  dirtyFiles?: { status: string; path: string }[];
  openChanges?: ChangeItem[];
  extraNote?: string | null;
}): string {
  const {
    project,
    sourceEngine,
    targetEngine,
    sourceSessionTitle,
    sourceSummary,
    progressEntries = [],
    dirtyFiles = [],
    openChanges = [],
    extraNote,
  } = params;

  const title = projectTitle(project);
  const fromLabel = sourceEngine ? engineDisplayName(sourceEngine) : "项目现场";
  const toLabel = engineDisplayName(targetEngine);

  const lines: string[] = [];
  lines.push(`# 跨引擎任务接力：${fromLabel} → ${toLabel}`);
  lines.push("");
  lines.push(`- **项目**：${title}（\`${project.path}\`）`);
  if (project.health.git.branch) {
    lines.push(
      `- **Git 状态**：分支 \`${project.health.git.branch}\`${
        project.health.git.dirtyCount > 0
          ? `（${project.health.git.dirtyCount} 处未提交改动）`
          : "（工作区干净）"
      }`
    );
  }
  if (project.currentFocus.trim()) {
    lines.push(`- **当前焦点**：${project.currentFocus.trim()}`);
  }

  const trimmedSummary = sourceSummary?.trim();
  if (trimmedSummary) {
    lines.push("");
    lines.push(
      `## 上一会话交接摘要${sourceSessionTitle ? `（${sourceSessionTitle}）` : ""}`
    );
    lines.push(
      trimmedSummary.length > 1200
        ? `${trimmedSummary.slice(0, 1199)}…`
        : trimmedSummary
    );
  } else if (progressEntries.length > 0) {
    lines.push("");
    lines.push("## 最近进展");
    for (const p of progressEntries.slice(0, 3)) {
      lines.push(`- ${clampOneLine(p.content, 180)}`);
    }
  }

  if (dirtyFiles.length > 0) {
    lines.push("");
    lines.push(`## 当前未提交改动（共 ${dirtyFiles.length} 处，请先核对勿覆盖）`);
    for (const f of dirtyFiles.slice(0, 15)) {
      lines.push(`- \`[${f.status || "M"}]\` \`${f.path}\``);
    }
    if (dirtyFiles.length > 15) {
      lines.push(`- …其余 ${dirtyFiles.length - 15} 处未提交改动`);
    }
  }

  const activeTodos = openChanges
    .filter((c) => c.status === "in_progress" || c.status === "open")
    .slice(0, 5);
  if (activeTodos.length > 0) {
    lines.push("");
    lines.push("## 待继续推进的任务");
    activeTodos.forEach((item, idx) => {
      const statusTag = item.status === "in_progress" ? "进行中" : "待处理";
      lines.push(
        `${idx + 1}. [${statusTag} · ${PRIORITY_META[item.priority].label}优] ${item.title}`
      );
    });
  }

  if (extraNote?.trim()) {
    lines.push("");
    lines.push("## 本次接力补充指令");
    lines.push(extraNote.trim());
  }

  lines.push("");
  lines.push(
    "请先快速核对当前未提交改动与交接上下文，直接从上述进度接着推进，不要推倒重来。"
  );

  return lines.join("\n");
}
