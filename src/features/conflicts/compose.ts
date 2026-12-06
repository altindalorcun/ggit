import type { ConflictText } from "../../ipc/bindings/ConflictText";
import type { Eol } from "../../ipc/bindings/Eol";
import type { HunkChoice } from "../../ipc/bindings/HunkChoice";
import type { Region } from "../../ipc/bindings/Region";

/** A conflicted file's text view (its regions, and how to write them back). */
export type RegionsText = Extract<ConflictText, { kind: "regions" }>;

type Conflict = Extract<Region, { kind: "conflict" }>;

/** The four marker characters, in block order. */
const MARKER = { ours: "<", base: "|", split: "=", theirs: ">" } as const;

/** The line break a file's own text uses where one has to be added: CRLF only for CRLF files. */
export function lineBreakOf(eol: Eol): string {
  return eol === "crlf" ? "\r\n" : "\n";
}

/** `text`, ending in a line break unless it is empty (text between markers always does). */
function terminated(text: string, lineBreak: string): string {
  return text === "" || text.endsWith("\n") ? text : text + lineBreak;
}

function markerLine(char: string, size: number, label: string, lineBreak: string): string {
  const marker = char.repeat(size);
  return (label === "" ? marker : `${marker} ${label}`) + lineBreak;
}

/** An unchosen conflict, written back with its markers (the base section when it has one). */
function withMarkers(region: Conflict, size: number, lineBreak: string): string {
  let out = markerLine(MARKER.ours, size, region.oursLabel, lineBreak);
  out += terminated(region.ours, lineBreak);
  if (region.base !== null) {
    out += markerLine(MARKER.base, size, "", lineBreak);
    out += terminated(region.base, lineBreak);
  }
  out += markerLine(MARKER.split, size, "", lineBreak);
  out += terminated(region.theirs, lineBreak);
  out += markerLine(MARKER.theirs, size, region.theirsLabel, lineBreak);
  return out;
}

/**
 * The side whose text ends the result when `region` is the file's last region and resolves
 * to `choice`: `null` when its chosen text is empty (the result then ends with earlier text).
 */
function endingSide(region: Conflict, choice: HunkChoice): "ours" | "theirs" | null {
  const ours = region.ours !== "" ? "ours" : null;
  const theirs = region.theirs !== "" ? "theirs" : null;
  if (choice === "ours") return ours;
  if (choice === "theirs") return theirs;
  return theirs ?? ours;
}

/** `text` without one trailing `\r\n` or `\n`. */
function stripLineBreak(text: string): string {
  if (text.endsWith("\r\n")) return text.slice(0, -2);
  if (text.endsWith("\n")) return text.slice(0, -1);
  return text;
}

/**
 * The result text for `choices` (one per conflict region, in file order), as the backend
 * composes it: the Common texts verbatim and each conflict's chosen side. `both` is ours
 * then theirs, with the file's line break between them when ours is non-empty and lacks a
 * final one. When the file ends in a conflict whose chosen text ends with a side git added
 * a final newline to (that side's stage has none), that line break is dropped, so the
 * result equals the stage. A conflict without a choice (`null`, or past the end of
 * `choices`) keeps its markers, `text.markerSize` long, written with the file's line break.
 */
export function composeResult(text: RegionsText, choices: readonly (HunkChoice | null)[]): string {
  const lineBreak = lineBreakOf(text.eol);
  let out = "";
  let conflict = 0;
  let last: { region: Conflict; choice: HunkChoice | null } | null = null;
  for (const region of text.regions) {
    last = null;
    if (region.kind === "common") {
      out += region.text;
      continue;
    }
    const choice = choices[conflict++] ?? null;
    last = { region, choice };
    switch (choice) {
      case "ours":
        out += region.ours;
        break;
      case "theirs":
        out += region.theirs;
        break;
      case "both":
        out += region.ours;
        if (region.ours !== "" && !region.ours.endsWith("\n")) out += lineBreak;
        out += region.theirs;
        break;
      case null:
        out += withMarkers(region, text.markerSize, lineBreak);
        break;
    }
  }
  if (last !== null && last.choice !== null) {
    const side = endingSide(last.region, last.choice);
    const added =
      (side === "ours" && text.oursNoFinalNewline) ||
      (side === "theirs" && text.theirsNoFinalNewline);
    if (added) out = stripLineBreak(out);
  }
  return out;
}

/**
 * Whether `line` (without its line ending) is a conflict marker of `size` characters, as
 * the backend reads them: `<`, `|` or `>` × size followed by a space or the end of the
 * line; `=` × size followed by the end of the line.
 */
function isMarker(line: string, size: number): boolean {
  const ch = line[0];
  if (ch !== "<" && ch !== "|" && ch !== "=" && ch !== ">") return false;
  if (line.length < size) return false;
  for (let i = 1; i < size; i++) if (line[i] !== ch) return false;
  const rest = line.slice(size);
  if (ch === "=") return rest === "";
  return rest === "" || rest.startsWith(" ");
}

/**
 * How many lines of `text` are conflict markers of `size` characters (in a block or stray),
 * counted as the backend counts `ConflictFile.markerCount`.
 */
export function countMarkers(text: string, size: number): number {
  const lines = text.split("\n");
  let count = 0;
  lines.forEach((line, i) => {
    // Only a line that ends in `\n` can end in `\r\n`.
    const body = i < lines.length - 1 && line.endsWith("\r") ? line.slice(0, -1) : line;
    if (isMarker(body, size)) count++;
  });
  return count;
}
