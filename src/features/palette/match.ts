/** The palette shows at most this many rows. */
export const MAX_RESULTS = 50;

/** One character of a folded text, and whether a word starts at it. */
interface Folded {
  chars: string[];
  wordStart: boolean[];
}

const SEPARATOR = /[\s\p{P}\p{S}]/u;
const COMBINING_MARK = /\p{M}/gu;
const UPPER = /\p{Lu}/u;
const LOWER_OR_DIGIT = /[\p{Ll}\p{N}]/u;

/**
 * One character, folded: Turkish dotless and dotted i become `i` (whatever the locale's
 * casing rules), then diacritics are stripped (NFD, combining marks removed) and the rest
 * lower-cased. Usually one character, sometimes none (a lone combining mark) or more.
 */
function foldChar(ch: string): string {
  if (ch === "ı" || ch === "İ") return "i";
  return ch.normalize("NFD").replace(COMBINING_MARK, "").toLowerCase();
}

/** `text` folded for matching: case-, diacritic- and Turkish-i-insensitive. */
export function fold(text: string): string {
  let out = "";
  for (const ch of text) out += foldChar(ch);
  return out;
}

function foldWithWordStarts(text: string): Folded {
  const chars: string[] = [];
  const wordStart: boolean[] = [];
  let prev = "";
  for (const ch of text) {
    // A word starts after a separator, at a camelCase hump, and at the very beginning.
    const start =
      !SEPARATOR.test(ch) &&
      (prev === "" || SEPARATOR.test(prev) || (UPPER.test(ch) && LOWER_OR_DIGIT.test(prev)));
    const folded = foldChar(ch);
    let first = true;
    for (const f of folded) {
      chars.push(f);
      wordStart.push(start && first);
      first = false;
    }
    prev = ch;
  }
  return { chars, wordStart };
}

const MATCH = 1;
const WORD_START = 8;
const CONTIGUOUS = 6;
/** Per character skipped between two matched characters. */
const GAP = 1;
/** Per character before the first match: earlier is better, but only just. */
const LEADING = 0.1;

/**
 * Scores `text` against `query` as a subsequence, ignoring case, diacritics and whitespace
 * in the query (Turkish `ı`/`İ` fold to `i`). Higher is better: matches at word starts and
 * in contiguous runs score most, gaps cost a little. `null` when `text` does not contain
 * every query character in order. An empty query matches everything with `0`.
 */
export function match(query: string, text: string): number | null {
  const q = [...fold(query).replace(/\s+/g, "")];
  if (q.length === 0) return 0;
  const { chars: t, wordStart } = foldWithWordStarts(text);
  if (q.length > t.length) return null;

  // prev[j]: best score with the previous query character matched at t[j].
  let prev: number[] = new Array<number>(t.length).fill(-Infinity);
  for (let j = 0; j < t.length; j++) {
    if (t[j] === q[0]) prev[j] = MATCH + (wordStart[j] ? WORD_START : 0) - LEADING * j;
  }
  for (let i = 1; i < q.length; i++) {
    const cur = new Array<number>(t.length).fill(-Infinity);
    // Best earlier match, less the gap from it to here.
    let gapped = -Infinity;
    for (let j = 1; j < t.length; j++) {
      const before = prev[j - 1] ?? -Infinity;
      gapped = Math.max(gapped - GAP, before);
      if (t[j] !== q[i]) continue;
      const best = Math.max(before + CONTIGUOUS, gapped);
      if (best === -Infinity) continue;
      cur[j] = best + MATCH + (wordStart[j] ? WORD_START : 0);
    }
    prev = cur;
  }
  const score = Math.max(...prev);
  return score === -Infinity ? null : score;
}

/**
 * The items `query` matches, best first; equal scores keep their given order. At most
 * `limit` of them.
 */
export function rank<T>(
  items: readonly T[],
  query: string,
  text: (item: T) => string,
  limit = MAX_RESULTS,
): T[] {
  const scored: { item: T; score: number; index: number }[] = [];
  items.forEach((item, index) => {
    const score = match(query, text(item));
    if (score !== null) scored.push({ item, score, index });
  });
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.slice(0, limit).map((s) => s.item);
}
