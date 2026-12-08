import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import en from "./locales/en.json";

/**
 * Template-literal prefixes the app builds i18n keys from (`t(`diff.side.${side}`)`). Keys
 * under them are reached at runtime, so the dead-copy check cannot see them being used.
 */
export const DYNAMIC_KEY_PREFIXES: readonly string[] = [
  "actions.",
  "askpass.title.",
  "branches.exists.",
  "conflicts.",
  "conflicts.kind.",
  "detail.status.",
  "diff.noneLeft.",
  "diff.side.",
  "errors.",
  "firstRun.identity.problems.",
  "gitAction.errors.",
  "gitAction.risky.",
  "merge.banner.",
  "palette.kind.",
  "palette.steps.",
  "refName.reasons.",
  "remotes.add.urlReasons.",
  "remotes.cancel.",
  "remotes.cancelled.",
  "remotes.kind.",
  "remotes.progress.",
  "sidebar.aheadBehind.",
  "tutorial.confirm.",
  "tutorial.hints.",
  "tutorial.missions.",
  "welcome.clone.nameReasons.",
  "welcome.clone.urlReasons.",
];

function flatten(obj: Record<string, unknown>, prefix = ""): string[] {
  return Object.entries(obj).flatMap(([k, v]) =>
    typeof v === "object" && v !== null
      ? flatten(v as Record<string, unknown>, `${prefix}${k}.`)
      : [`${prefix}${k}`],
  );
}

/** A plural key's base: `x_one` and `x_other` both count as `x`. */
const base = (key: string) => key.replace(/_(zero|one|two|few|many|other)$/, "");

const enKeys = flatten(en);
const enBases = new Set(enKeys.map(base));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "bindings" ? [] : sourceFiles(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

const source = sourceFiles(join(process.cwd(), "src"))
  .map((path) => readFileSync(path, "utf8"))
  .join("\n");

/** `t("a.b")`, `i18next.t('a.b')`, `i18nKey="a.b"` and keys written inside `t(`…`)`. */
const callKeys = new Set(
  [...source.matchAll(/(?:\bt\(\s*|i18nKey=)\{?["'`]([^"'`$]+)["'`]/g)].map((m) => m[1] ?? ""),
);

/**
 * Every dotted string literal that is an en key: covers keys stored in data and passed to
 * `t` later (registry labels, Mission copy, `reason("busy")`-style helpers).
 */
const keyLiterals = new Set(
  [...source.matchAll(/["'`]([a-zA-Z][A-Za-z0-9]*(?:\.[A-Za-z0-9_]+)+)["'`]/g)]
    .map((m) => m[1] ?? "")
    .filter((s) => enBases.has(s)),
);

/** Template literals like `` `diff.side.${side}` `` whose first segment is an en namespace. */
const namespaces = new Set(enKeys.map((k) => k.split(".")[0]));
const templatePrefixes = new Set(
  [...source.matchAll(/`([a-zA-Z][A-Za-z0-9]*(?:\.[A-Za-z0-9_]+)*\.)\$\{/g)]
    .map((m) => m[1] ?? "")
    .filter((p) => namespaces.has(p.split(".")[0])),
);

describe("i18n key usage", () => {
  it("finds the keys it is supposed to check", () => {
    expect(callKeys.size).toBeGreaterThan(200);
    expect(templatePrefixes.size).toBeGreaterThan(10);
  });

  it("has every literal key the code passes to t in en.json", () => {
    const missing = [...callKeys].filter(
      (k) => !enBases.has(k) && !/\s/.test(k) && k.includes("."),
    );
    expect(missing.sort()).toEqual([]);
  });

  it("has a dynamic prefix for every template-literal key the code builds", () => {
    const unlisted = [...templatePrefixes].filter(
      (p) => !DYNAMIC_KEY_PREFIXES.some((known) => p.startsWith(known)),
    );
    expect(unlisted.sort()).toEqual([]);
  });

  it("only lists dynamic prefixes that have keys", () => {
    const empty = DYNAMIC_KEY_PREFIXES.filter((p) => !enKeys.some((k) => k.startsWith(p)));
    expect(empty).toEqual([]);
  });

  it("has no dead copy: every en.json key is used or under a dynamic prefix", () => {
    const dead = enKeys.filter(
      (k) =>
        !callKeys.has(base(k)) &&
        !keyLiterals.has(base(k)) &&
        !DYNAMIC_KEY_PREFIXES.some((p) => k.startsWith(p)),
    );
    expect(dead).toEqual([]);
  });
});
