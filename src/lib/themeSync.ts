import type { AppSettings, UiDensity, VisualPreset } from "../types";

export function normalizeVisualPreset(raw?: string | null): VisualPreset {
  if (raw === "paper" || raw === "obsidian" || raw === "vanguard") {
    return raw;
  }
  return "neutral";
}

export function normalizeUiDensity(raw?: string | null): UiDensity {
  return raw === "compact" ? "compact" : "comfortable";
}

/**
 * Apply theme (light/dark/system), visualPreset, and uiDensity to document.documentElement
 * and return a cleanup callback for the system color-scheme media query listener.
 */
export function applyDocumentTheme(
  settings: Pick<AppSettings, "theme" | "visualPreset" | "uiDensity">
): () => void {
  const root = document.documentElement;
  const preset = normalizeVisualPreset(settings.visualPreset);
  const density = normalizeUiDensity(settings.uiDensity);
  root.setAttribute("data-preset", preset);
  root.setAttribute("data-density", density);

  const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
  const updateDark = () => {
    const isDark =
      settings.theme === "dark" ||
      (settings.theme === "system" && Boolean(mq?.matches));
    root.classList.toggle("dark", isDark);
  };
  updateDark();
  if (settings.theme === "system" && mq?.addEventListener) {
    mq.addEventListener("change", updateDark);
    return () => mq.removeEventListener("change", updateDark);
  }
  return () => {};
}
