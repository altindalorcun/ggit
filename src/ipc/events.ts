import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { CommandLogEntry } from "./bindings/CommandLogEntry";
import type { RepoChanged } from "./bindings/RepoChanged";

/** Event names; keep in sync with src-tauri/src/events.rs. */
export const COMMAND_LOG_EVENT = "command-log";
export const REPO_CHANGED_EVENT = "repo-changed";

export function onCommandLog(cb: (e: CommandLogEntry) => void): Promise<UnlistenFn> {
  return listen<CommandLogEntry>(COMMAND_LOG_EVENT, (event) => cb(event.payload));
}

/** Fires after every backend session invalidation (watcher, write, or manual refresh). */
export function onRepoChanged(cb: (e: RepoChanged) => void): Promise<UnlistenFn> {
  return listen<RepoChanged>(REPO_CHANGED_EVENT, (event) => cb(event.payload));
}
