import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { CommandLogEntry } from "./bindings/CommandLogEntry";
import type { RepoChanged } from "./bindings/RepoChanged";
import type { RepoWatchFailed } from "./bindings/RepoWatchFailed";

/** Event names; keep in sync with src-tauri/src/events.rs. */
export const COMMAND_LOG_EVENT = "command-log";
export const REPO_CHANGED_EVENT = "repo-changed";
export const REPO_WATCH_FAILED_EVENT = "repo-watch-failed";

export function onCommandLog(cb: (e: CommandLogEntry) => void): Promise<UnlistenFn> {
  return listen<CommandLogEntry>(COMMAND_LOG_EVENT, (event) => cb(event.payload));
}

/** Fires after every backend session invalidation (watcher, write, or manual refresh). */
export function onRepoChanged(cb: (e: RepoChanged) => void): Promise<UnlistenFn> {
  return listen<RepoChanged>(REPO_CHANGED_EVENT, (event) => cb(event.payload));
}

/**
 * Fires at most once per open repository when its filesystem watcher fails or its folder
 * disappears: changes made outside ggit no longer show up until a manual refresh.
 */
export function onRepoWatchFailed(cb: (e: RepoWatchFailed) => void): Promise<UnlistenFn> {
  return listen<RepoWatchFailed>(REPO_WATCH_FAILED_EVENT, (event) => cb(event.payload));
}
