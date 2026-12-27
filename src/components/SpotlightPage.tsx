import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { isArchived } from "../lib/archive";
import { getEnabledEngines } from "../lib/aiEngine";
import {
  buildProjectBookmarkIndex,
  buildProjectBookmarkInput,
} from "../lib/bookmarks";
import { applyDocumentTheme } from "../lib/themeSync";
import type { AppSettings, BookmarkRecord, ProjectView } from "../types";
import { CommandPalette } from "./CommandPalette";

const DEFAULT_SPOTLIGHT_SETTINGS: AppSettings = {
  editorCommand: 'code "{path}"',
  terminalCommand: 'wt.exe -d "{path}"',
  theme: "system",
  staleThresholdMinutes: 10,
  closeToTray: true,
  launchAtLogin: false,
  releaseKeepVersions: 3,
  stealthShortcutEnabled: true,
  spotlightShortcutEnabled: true,
  spotlightShortcut: "Alt+Space",
  visualPreset: "neutral",
};

export function SpotlightPage() {
  const [projects, setProjects] = useState<ProjectView[]>([]);
  const [projectBookmarks, setProjectBookmarks] = useState<BookmarkRecord[]>([]);
  const starredProjectIds = useMemo(
    () => buildProjectBookmarkIndex(projectBookmarks),
    [projectBookmarks]
  );
  const [settings, setSettings] = useState<AppSettings>(
    DEFAULT_SPOTLIGHT_SETTINGS
  );
  const [initialQuery, setInitialQuery] = useState(
    () => (window as Window & { __initialSpotlightQuery?: string }).__initialSpotlightQuery ?? "",
  );
  const [focusNonce, setFocusNonce] = useState(0);

  // Transparent frameless viewport with zero scrollbars
  useEffect(() => {
    const html = document.documentElement;
    const body = document.body;
    const root = document.getElementById("root");
    html.style.background = "transparent";
    body.style.background = "transparent";
    body.style.overflow = "hidden";
    body.style.margin = "0";
    if (root) root.style.background = "transparent";
  }, []);

  // Sync theme + visualPreset with main app settings
  useEffect(() => applyDocumentTheme(settings), [settings.theme, settings.visualPreset]);

  const refreshWarmSnapshot = useCallback(async () => {
    const [projRes, setRes, bmRes] = await Promise.allSettled([
      api.listProjectsFast(),
      api.getSettings(),
      api.listBookmarks("project"),
    ]);
    if (projRes.status === "fulfilled") {
      setProjects(projRes.value);
    }
    if (setRes.status === "fulfilled") {
      setSettings(setRes.value);
    }
    if (bmRes.status === "fulfilled") {
      setProjectBookmarks(bmRes.value);
    }
  }, []);

  useEffect(() => {
    void refreshWarmSnapshot();
  }, [refreshWarmSnapshot]);

  // Listen to backend spotlight-opened & settings-changed events
  useEffect(() => {
    let disposed = false;
    let unlistenOpened: (() => void) | null = null;
    let unlistenSettings: (() => void) | null = null;
    let unlistenBookmarks: (() => void) | null = null;

    listen<{ initialQuery?: string }>("spotlight-opened", (ev) => {
      const q =
        typeof ev.payload?.initialQuery === "string"
          ? ev.payload.initialQuery
          : "";
      setInitialQuery(q);
      setFocusNonce((n) => n + 1);
      // Quietly refresh cached projects & bookmarks in background without blocking 0ms first frame
      api
        .listProjectsFast()
        .then((rows) => {
          if (!disposed) setProjects(rows);
        })
        .catch(() => {});
      api
        .listBookmarks("project")
        .then((rows) => {
          if (!disposed) setProjectBookmarks(rows);
        })
        .catch(() => {});
    }).then((fn) => {
      if (disposed) fn();
      else unlistenOpened = fn;
    });

    listen("settings-changed", () => {
      api
        .getSettings()
        .then((s) => {
          if (!disposed) setSettings(s);
        })
        .catch(() => {});
    }).then((fn) => {
      if (disposed) fn();
      else unlistenSettings = fn;
    });

    listen("bookmarks-changed", () => {
      api
        .listBookmarks("project")
        .then((rows) => {
          if (!disposed) setProjectBookmarks(rows);
        })
        .catch(() => {});
    }).then((fn) => {
      if (disposed) fn();
      else unlistenBookmarks = fn;
    });

    return () => {
      disposed = true;
      if (unlistenOpened) unlistenOpened();
      if (unlistenSettings) unlistenSettings();
      if (unlistenBookmarks) unlistenBookmarks();
    };
  }, []);

  const hideSelf = useCallback(() => {
    api.hideSpotlightWindow().catch(() => {});
  }, []);

  const dispatchMainAction = useCallback((payload: Record<string, unknown>) => {
    api.spotlightDispatchMainAction(payload).catch(() => {});
  }, []);

  return (
    <div className="flex h-screen w-screen flex-col bg-transparent p-2.5">
      <CommandPalette
        open
        standalone
        initialQuery={initialQuery}
        focusNonce={focusNonce}
        onClose={hideSelf}
        projects={projects}
        defaultAiEngine={settings.defaultAiEngine ?? "claude"}
        enabledAiEngines={getEnabledEngines(settings)}
        onOpenProject={(id) =>
          dispatchMainAction({ type: "open_project", projectId: id })
        }
        onOpenProjectTab={(id, tab) =>
          dispatchMainAction({
            type: "open_project_tab",
            projectId: id,
            tab,
          })
        }
        onOpenEditor={(path) => {
          api.openInEditor(path).catch(() => {});
        }}
        onOpenTerminal={(path) => {
          api.openInTerminal(path).catch(() => {});
        }}
        onOpenExplorer={(path) => {
          api.openInExplorer(path).catch(() => {});
        }}
        onQuickAddChange={async (projectId, title, priority = "medium") => {
          await api.createChangeItem({
            projectId,
            title,
            kind: "feature",
            priority,
          });
          api.listProjectsFast().then(setProjects).catch(() => {});
        }}
        onQuickChangeStage={async (projectId, stage) => {
          const target = projects.find((p) => p.id === projectId);
          if (stage === "archived" || (target && isArchived(target))) {
            await api.applyArchiveAction({
              archive: stage === "archived",
              projectIds: [projectId],
              restoreStage: stage === "archived" ? undefined : stage,
            });
          } else {
            await api.updateProject({ id: projectId, stage });
          }
          api.listProjectsFast().then(setProjects).catch(() => {});
        }}
        onTogglePin={async (p) => {
          await api.updateProject({ id: p.id, isPinned: !p.isPinned });
          api.listProjectsFast().then(setProjects).catch(() => {});
        }}
        starredProjectIds={starredProjectIds}
        onToggleStar={async (p) => {
          if (starredProjectIds.has(p.id)) {
            await api.removeBookmark("project", p.id);
          } else {
            await api.upsertBookmark(buildProjectBookmarkInput(p));
          }
          api.listBookmarks("project").then(setProjectBookmarks).catch(() => {});
        }}
        onSelectTab={(tab) =>
          dispatchMainAction({ type: "select_tab", tab })
        }
        onRefreshAll={() => dispatchMainAction({ type: "refresh_all" })}
        onAddManualProject={() => dispatchMainAction({ type: "batch_import" })}
        onQuickCapture={() => {
          setInitialQuery("+ ");
          setFocusNonce((n) => n + 1);
        }}
        onSmartHideStale={() => dispatchMainAction({ type: "smart_hide" })}
        onSyncAllSessions={() => dispatchMainAction({ type: "sync_sessions" })}
        onCycleVisualPreset={() => dispatchMainAction({ type: "cycle_preset" })}
        onToggleFloatingBall={() =>
          dispatchMainAction({ type: "toggle_floating_ball" })
        }
        onOpenCliToolbox={() =>
          dispatchMainAction({ type: "select_tab", tab: "cli" })
        }
        onOpenAiAssets={() =>
          dispatchMainAction({ type: "select_tab", tab: "assets" })
        }
        onOpenT3Thread={(threadId) =>
          dispatchMainAction({ type: "open_t3_thread", threadId })
        }
        t3HomeOverride={settings.t3codeHomePath?.trim() || null}
      />
    </div>
  );
}
