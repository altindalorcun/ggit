import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { AskpassPrompt } from "./bindings/AskpassPrompt";
import type { CommandLogEntry } from "./bindings/CommandLogEntry";
import type { OpProgress } from "./bindings/OpProgress";
import type { RepoChanged } from "./bindings/RepoChanged";
import type { RepoWatchFailed } from "./bindings/RepoWatchFailed";

/** Event names; keep in sync with src-tauri/src/events.rs. */
export const COMMAND_LOG_EVENT = "command-log";
export const REPO_CHANGED_EVENT = "repo-changed";
export const REPO_WATCH_FAILED_EVENT = "repo-watch-failed";
export const ASKPASS_PROMPT_EVENT = "askpass-prompt";
export const OP_PROGRESS_EVENT = "op-progress";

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

/**
 * Fires when git or ssh asks for a password, passphrase, username or host-key
 * confirmation during a network operation. Answer with `answerAskpass(requestId, …)`.
 */
export function onAskpassPrompt(cb: (e: AskpassPrompt) => void): Promise<UnlistenFn> {
  return listen<AskpassPrompt>(ASKPASS_PROMPT_EVENT, (event) => cb(event.payload));
}

/**
 * Progress of a running network operation (`planId`; `repoId` is `null` for a clone), at
 * most about ten updates a second per operation.
 */
export function onOpProgress(cb: (e: OpProgress) => void): Promise<UnlistenFn> {
  return listen<OpProgress>(OP_PROGRESS_EVENT, (event) => cb(event.payload));
}
