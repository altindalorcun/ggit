import { invoke } from "@tauri-apps/api/core";
import type { CommandLogEntry } from "./bindings/CommandLogEntry";
import type { AppInfo } from "./bindings/AppInfo";

export function appInfo(): Promise<AppInfo> {
  return invoke<AppInfo>("app_info");
}

/** Re-runs the git probe (e.g. after installing git) and returns the fresh app info. */
export function reprobeGit(): Promise<AppInfo> {
  return invoke<AppInfo>("reprobe_git");
}

/** Recent Command Log entries (oldest first), for entries emitted before the UI subscribed. */
export function commandLogBacklog(): Promise<CommandLogEntry[]> {
  return invoke<CommandLogEntry[]>("command_log_backlog");
}

/**
 * Answers an `askpass-prompt`: the typed text, or `null` to cancel. The only IPC call
 * that carries a secret; never log its argument.
 */
export function answerAskpass(requestId: string, answer: string | null): Promise<void> {
  return invoke<void>("answer_askpass", { requestId, answer });
}
