import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { CommandLogEntry } from "./bindings/CommandLogEntry";

export function onCommandLog(cb: (e: CommandLogEntry) => void): Promise<UnlistenFn> {
  return listen<CommandLogEntry>("command-log", (event) => cb(event.payload));
}
