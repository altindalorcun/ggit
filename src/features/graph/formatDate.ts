const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const MONTH = 30 * DAY;
const YEAR = 365 * DAY;

// Formatter construction is expensive and rows format on every mount: cache per language.
const relativeFormats = new Map<string, Intl.RelativeTimeFormat>();
const absoluteFormats = new Map<string, Intl.DateTimeFormat>();

function relativeFormat(language: string): Intl.RelativeTimeFormat {
  let f = relativeFormats.get(language);
  if (!f) {
    f = new Intl.RelativeTimeFormat(language, { numeric: "auto" });
    relativeFormats.set(language, f);
  }
  return f;
}

function absoluteFormat(language: string): Intl.DateTimeFormat {
  let f = absoluteFormats.get(language);
  if (!f) {
    f = new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "short" });
    absoluteFormats.set(language, f);
  }
  return f;
}

/**
 * Relative commit date ("3 days ago" / "3 gün önce") in `language`. Units step up
 * with age; times in the future (clock skew) read as "now".
 */
export function formatDate(unixSeconds: number, language: string, nowMs = Date.now()): string {
  const f = relativeFormat(language);
  const age = Math.max(0, nowMs / 1000 - unixSeconds);
  if (age < MINUTE) return f.format(0, "second");
  if (age < HOUR) return f.format(-Math.floor(age / MINUTE), "minute");
  if (age < DAY) return f.format(-Math.floor(age / HOUR), "hour");
  if (age < WEEK) return f.format(-Math.floor(age / DAY), "day");
  if (age < MONTH) return f.format(-Math.floor(age / WEEK), "week");
  if (age < YEAR) return f.format(-Math.max(1, Math.floor(age / MONTH)), "month");
  return f.format(-Math.floor(age / YEAR), "year");
}

/** Absolute date and time for tooltips, in `language`. */
export function formatAbsoluteDate(unixSeconds: number, language: string): string {
  return absoluteFormat(language).format(new Date(unixSeconds * 1000));
}
