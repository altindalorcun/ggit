/** Serialized shape of `GitError` in ggit-core (`{ kind, message }`). */
export interface IpcError {
  kind: string;
  message: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

/**
 * Normalizes whatever a rejected `invoke` produced: a `{ kind, message }` object from
 * ggit-core, a plain string (Tauri's own rejections), or anything else.
 */
export function toIpcError(e: unknown): IpcError {
  if (isRecord(e) && typeof e.kind === "string" && typeof e.message === "string") {
    return { kind: e.kind, message: e.message };
  }
  if (typeof e === "string") return { kind: "unknown", message: e };
  if (e instanceof Error) return { kind: "unknown", message: e.message };
  return { kind: "unknown", message: "Unknown error" };
}
