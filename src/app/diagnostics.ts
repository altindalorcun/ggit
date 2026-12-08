import { error as pluginError } from "@tauri-apps/plugin-log";

/** The message and stack of a thrown value; nothing else about it. */
export function describeError(e: unknown): string {
  if (e instanceof Error) {
    // WebKit stacks hold frames only; V8 stacks start with "Name: message".
    const header = `${e.name}: ${e.message}`;
    const stack = e.stack ?? "";
    return stack.startsWith(header) ? stack : stack === "" ? header : `${header}\n${stack}`;
  }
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
