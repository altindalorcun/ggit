/** Number of `--lane-N` colors in the design tokens. */
export const LANE_COLOR_COUNT = 8;

export interface TextRun {
  text: string;
  mark: boolean;
}

/**
 * Splits `text` into plain and highlighted runs. `ranges` are `[start, end)` indices in
 * chars (Unicode scalars), as ggit-core reports them; JS strings are UTF-16, so slicing
 * happens on code points. Ranges are clamped; empty or inverted ones are ignored.
 */
export function splitHighlights(
  text: string,
  ranges: readonly (readonly [number, number])[],
): TextRun[] {
  if (ranges.length === 0) return [{ text, mark: false }];
  const chars = Array.from(text);
  const runs: TextRun[] = [];
  let cursor = 0;
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  for (const [rawStart, rawEnd] of sorted) {
    const start = Math.max(cursor, Math.min(rawStart, chars.length));
    const end = Math.min(rawEnd, chars.length);
    if (end <= start) continue;
    if (start > cursor) runs.push({ text: chars.slice(cursor, start).join(""), mark: false });
    runs.push({ text: chars.slice(start, end).join(""), mark: true });
    cursor = end;
  }
  if (cursor < chars.length) runs.push({ text: chars.slice(cursor).join(""), mark: false });
  return runs;
}

/** "Ada Lovelace" → "AL"; a single name gives one letter; no letters give "?". */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const first = words[0];
  if (!first) return "?";
  const last = words.length > 1 ? words[words.length - 1] : undefined;
  const letter = (word: string) => Array.from(word)[0] ?? "";
  return (letter(first) + (last ? letter(last) : "")).toLocaleUpperCase();
}

/** Stable lane-color index for an email (FNV-1a over the normalized address). */
export function avatarColorIndex(email: string): number {
  const normalized = email.trim().toLowerCase();
  let hash = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i++) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % LANE_COLOR_COUNT;
}

/** Commit message → first line (summary) and the rest (body), trimmed. */
export function splitMessage(message: string): { summary: string; body: string } {
  const newline = message.indexOf("\n");
  if (newline === -1) return { summary: message.trim(), body: "" };
  return { summary: message.slice(0, newline).trim(), body: message.slice(newline + 1).trim() };
}

/** Last path segment and its directory (with trailing slash, or ""). */
export function splitPath(path: string): { dir: string; name: string } {
  const slash = path.lastIndexOf("/");
  return slash === -1
    ? { dir: "", name: path }
    : { dir: path.slice(0, slash + 1), name: path.slice(slash + 1) };
}

const LIST_ITEM = /^\s*(?:[-*+•]|\d+[.)])\s+/;
const TRAILER = /^[A-Za-z][\w-]*: \S/;
const PREFORMATTED = /^(?: {4}|\t)/;

/**
 * Undoes the 72-column hard wrapping of commit bodies so they flow in a narrow panel.
 * A line joins the one before it unless it starts a list item or a trailer, or either
 * line is indented code; blank lines still separate paragraphs.
 */
export function reflowBody(body: string): string {
  return body
    .split(/\n[ \t]*\n/)
    .map((paragraph) => {
      const out: string[] = [];
      for (const line of paragraph.split("\n")) {
        const prev = out[out.length - 1];
        const joins =
          prev !== undefined &&
          line.trim() !== "" &&
          !LIST_ITEM.test(line) &&
          !TRAILER.test(line) &&
          !PREFORMATTED.test(line) &&
          !PREFORMATTED.test(prev);
        if (joins) out[out.length - 1] = `${prev.trimEnd()} ${line.trim()}`;
        else out.push(line);
      }
      return out.join("\n");
    })
    .join("\n\n");
}
