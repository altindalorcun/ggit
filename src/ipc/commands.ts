import { invoke } from "@tauri-apps/api/core";
import type { AppInfo } from "./bindings/AppInfo";

export function appInfo(): Promise<AppInfo> {
  return invoke<AppInfo>("app_info");
}

/** Re-runs the git probe (e.g. after installing git) and returns the fresh app info. */
export function reprobeGit(): Promise<AppInfo> {
  return invoke<AppInfo>("reprobe_git");
}
