import type { NavTab } from "../components/Sidebar";

export interface NavEntry {
  tab: NavTab;
  projectId: string | null;
}

export interface NavHistoryState {
  entries: NavEntry[];
  index: number;
}

const MAX_HISTORY_ENTRIES = 40;

export function navEntriesEqual(a: NavEntry, b: NavEntry): boolean {
  return a.tab === b.tab && a.projectId === b.projectId;
}

export function createNavHistory(initial: NavEntry): NavHistoryState {
  return { entries: [initial], index: 0 };
}

export function pushNavEntry(
  state: NavHistoryState,
  next: NavEntry
): NavHistoryState {
  const current = state.entries[state.index];
  if (current && navEntriesEqual(current, next)) {
    return state;
  }
  const head = state.entries.slice(0, state.index + 1);
  head.push(next);
  if (head.length > MAX_HISTORY_ENTRIES) {
    head.shift();
  }
  return {
    entries: head,
    index: head.length - 1,
  };
}

export function canGoBack(state: NavHistoryState): boolean {
  return state.index > 0;
}

export function canGoForward(state: NavHistoryState): boolean {
  return state.index < state.entries.length - 1;
}

export function stepNavBack(
  state: NavHistoryState
): { state: NavHistoryState; entry: NavEntry | null } {
  if (!canGoBack(state)) return { state, entry: null };
  const nextIndex = state.index - 1;
  return {
    state: { ...state, index: nextIndex },
    entry: state.entries[nextIndex] ?? null,
  };
}

export function stepNavForward(
  state: NavHistoryState
): { state: NavHistoryState; entry: NavEntry | null } {
  if (!canGoForward(state)) return { state, entry: null };
  const nextIndex = state.index + 1;
  return {
    state: { ...state, index: nextIndex },
    entry: state.entries[nextIndex] ?? null,
  };
}
