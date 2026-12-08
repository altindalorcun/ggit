import { error as pluginError } from "@tauri-apps/plugin-log";

/** The message and stack of a thrown value; nothing else about it. */
export function describeError(e: unknown): string {
  if (e instanceof Error) return e.stack ?? `${e.name}: ${e.message}`;
  return typeof e === "string" ? e : "non-error value thrown";
}

/** Writes to the local diagnostics log; never throws (the log may be unavailable). */
export function logError(message: string): void {
  void Promise.resolve()
    .then(() => pluginError(message))
    .catch(() => {});
}

/** Sends uncaught errors and unhandled rejections to the diagnostics log. */
export function installGlobalErrorLogging(target: Window = window): void {
  target.addEventListener("error", (event) => {
    logError(`uncaught error: ${describeError(event.error ?? event.message)}`);
  });
  target.addEventListener("unhandledrejection", (event) => {
    logError(`unhandled rejection: ${describeError(event.reason)}`);
  });
}
