import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { CommandLogEntry } from "./bindings/CommandLogEntry";

/** Event name for Command Log entries; keep in sync with `COMMAND_LOG_EVENT` in src-tauri/src/state.rs. */
export const COMMAND_LOG_EVENT = "command-log";

export function onCommandLog(cb: (e: CommandLogEntry) => void): Promise<UnlistenFn> {
  return listen<CommandLogEntry>(COMMAND_LOG_EVENT, (event) => cb(event.payload));
}
