import type { TFunction } from "i18next";
import { toastGitError } from "../features/actions/useGitAction";
import { revealLogFile } from "../ipc/commands";

/** Help › Show Log File: reveals the diagnostics log; a failure is toasted as `openFailed`. */
export function showLogFile(t: TFunction): void {
  revealLogFile().catch((e: unknown) => toastGitError(e, t));
}
