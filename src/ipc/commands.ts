import { invoke } from "@tauri-apps/api/core";
import type { CommandLogEntry } from "./bindings/CommandLogEntry";
import type { AppInfo } from "./bindings/AppInfo";
import type { Identity } from "./bindings/Identity";
import type { OpPlanView } from "./bindings/OpPlanView";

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

/** The global `user.name` / `user.email`; a missing or blank value is `null`. */
export function getIdentity(): Promise<Identity> {
  return invoke<Identity>("get_identity");
}

/**
 * Plans `git config --global user.name|user.email`. Run it with `runDetachedPlan`,
 * which resolves to `{ repoPath: null }`; `invalidIdentity` names the field and problem.
 */
export function planSetIdentity(name: string, email: string): Promise<OpPlanView> {
  return invoke<OpPlanView>("plan_set_identity", { name, email });
}

/** Shows the local diagnostics log file (or its folder) in Finder, Files or Explorer. */
export function revealLogFile(): Promise<void> {
  return invoke<void>("reveal_log_file");
}
