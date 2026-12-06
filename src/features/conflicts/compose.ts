import type { Eol } from "../../ipc/bindings/Eol";
import type { HunkChoice } from "../../ipc/bindings/HunkChoice";
import type { Region } from "../../ipc/bindings/Region";

/** git's conflict markers are seven characters long. */
const MARKER = {
  ours: "<<<<<<<",
  base: "|||||||",
  split: "=======",
  theirs: ">>>>>>>",
} as const;

/** The line break a file's own text uses where one has to be added: CRLF only for CRLF files. */
export function lineBreakOf(eol: Eol): string {
  return eol === "crlf" ? "\r\n" : "\n";
}

/** `text`, ending in a line break unless it is empty (text between markers always does). */
function terminated(text: string, lineBreak: string): string {
  return text === "" || text.endsWith("\n") ? text : text + lineBreak;
}

function markerLine(marker: string, label: string, lineBreak: string): string {
  return (label === "" ? marker : `${marker} ${label}`) + lineBreak;
}

/** An unchosen conflict, written back with its markers (the base section when it has one). */
function withMarkers(region: Extract<Region, { kind: "conflict" }>, lineBreak: string): string {
  let out = markerLine(MARKER.ours, region.oursLabel, lineBreak);
  out += terminated(region.ours, lineBreak);
  if (region.base !== null) {
    out += markerLine(MARKER.base, "", lineBreak);
    out += terminated(region.base, lineBreak);
  }
  out += markerLine(MARKER.split, "", lineBreak);
  out += terminated(region.theirs, lineBreak);
  out += markerLine(MARKER.theirs, region.theirsLabel, lineBreak);
  return out;
}

/**
 * The result text for `choices` (one per conflict region, in file order), as the backend
 * composes it: the Common texts verbatim and each conflict's chosen side. `both` is ours
 * then theirs, with the file's line break between them when ours is non-empty and lacks a
 * final one. A conflict without a choice (`null`, or past the end of `choices`) keeps its
 * markers, written with the file's line break.
 */
export function composeResult(
  regions: readonly Region[],
  choices: readonly (HunkChoice | null)[],
  eol: Eol,
): string {
  const lineBreak = lineBreakOf(eol);
  let out = "";
  let conflict = 0;
  for (const region of regions) {
    if (region.kind === "common") {
      out += region.text;
      continue;
    }
    const choice = choices[conflict++] ?? null;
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
        out += withMarkers(region, lineBreak);
        break;
    }
  }
  return out;
}
