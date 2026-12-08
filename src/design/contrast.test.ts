import { join } from "node:path";
import process from "node:process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(process.cwd(), "src/design/tokens.css"), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);

type Rgba = { r: number; g: number; b: number; a: number };
type Rule = { selector: string; decls: Map<string, string>; children: Rule[] };

/** Minimal nested-block CSS parser: enough for tokens.css (rules, @media, @supports). */
function parseBlocks(src: string): Rule[] {
  const rules: Rule[] = [];
  let i = 0;
  while (i < src.length) {
    const open = src.indexOf("{", i);
    if (open === -1) break;
    const selector = src.slice(i, open).trim();
    let depth = 1;
    let j = open + 1;
    while (j < src.length && depth > 0) {
      if (src[j] === "{") depth++;
      else if (src[j] === "}") depth--;
      j++;
    }
    const body = src.slice(open + 1, j - 1);
    const children = body.includes("{") ? parseBlocks(body) : [];
    const decls = new Map<string, string>();
    // Declarations are the parts of the body outside nested blocks.
    let flat = body;
    for (let k = 0; k < 2 && flat.includes("{"); k++) {
      flat = flat.replace(/[^{};]*\{[^{}]*\}/g, "");
    }
    for (const m of flat.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
      decls.set(m[1], m[2].replace(/\s+/g, " ").trim());
    }
    rules.push({ selector, decls, children });
    i = j;
  }
  return rules;
}

const top = parseBlocks(css);
const media = (query: string) => top.find((r) => r.selector === `@media ${query}`)!;
const find = (rules: Rule[], selector: string) => rules.find((r) => r.selector === selector)!;

const light = find(top, ":root").decls;
const darkMedia = find(
  media("(prefers-color-scheme: dark)").children,
  ':root:not([data-theme="light"])',
).decls;
const darkAttr = find(top, ':root[data-theme="dark"]').decls;
// Plain-value layer of the contrast override (the nested @supports color-mix layer only
// ever moves values toward --text-primary, which this layer already bounds).
const contrastMore = find(media("(prefers-contrast: more)").children, ":root:root:root").decls;

function parseColor(value: string, theme: Map<string, string>, token: string): Rgba {
  const v = value.trim();
  const ref = /^var\((--[\w-]+)\)$/.exec(v);
  if (ref) {
    const next = theme.get(ref[1]);
    if (next === undefined) throw new Error(`${token}: ${v} is not defined in the theme block`);
    return parseColor(next, theme, ref[1]);
  }
  const hex = /^#([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(v);
  if (hex) {
    const h = hex[1].length === 3 ? [...hex[1]].map((c) => c + c).join("") : hex[1];
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
      a: 1,
    };
  }
  const fn = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/.exec(v);
  if (fn) return { r: +fn[1], g: +fn[2], b: +fn[3], a: fn[4] === undefined ? 1 : +fn[4] };
  throw new Error(`${token}: cannot resolve "${value}" to hex/rgb(a) for the contrast test`);
}

function over(fg: Rgba, bg: Rgba): Rgba {
  const a = fg.a;
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1,
  };
}

function luminance({ r, g, b }: Rgba): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function ratio(theme: Map<string, string>, fgToken: string, bgToken: string): number {
  const get = (t: string) => {
    const raw = theme.get(t);
    if (raw === undefined) throw new Error(`${t} is not defined in the theme`);
    return parseColor(raw, theme, t);
  };
  // Backgrounds are composited over the window surface; the foreground over its pair's background.
  const window = over(get("--bg-window"), { r: 255, g: 255, b: 255, a: 1 });
  const bg = over(get(bgToken), window);
  const fg = over(get(fgToken), bg);
  const [hi, lo] = [luminance(fg), luminance(bg)].sort((a, b) => b - a);
  return (hi + 0.05) / (lo + 0.05);
}

const SURFACES = ["--bg-window", "--bg-panel", "--bg-sidebar", "--bg-elevated"];
const LANES = Array.from({ length: 8 }, (_, i) => `--lane-${i}`);

const pairs: [string, string, number][] = [
  ...SURFACES.flatMap((s): [string, string, number][] => [
    ["--text-primary", s, 4.5],
    ["--text-secondary", s, 4.5],
    ["--text-tertiary", s, 4.5],
  ]),
  ["--text-tertiary", "--bg-selected", 4.5],
  ["--accent", "--bg-window", 4.5],
  ["--accent", "--bg-panel", 4.5],
  ["--accent-contrast", "--accent", 4.5],
  ["--focus-ring", "--bg-window", 3],
  ["--focus-ring", "--bg-panel", 3],
  ["--focus-ring", "--bg-selected", 3],
  ...LANES.map((l): [string, string, number] => [l, "--bg-window", 3]),
];

const themes: [string, Map<string, string>][] = [
  ["light", light],
  ["dark", new Map([...light, ...darkMedia])],
  ["light + prefers-contrast: more", new Map([...light, ...contrastMore])],
  ["dark + prefers-contrast: more", new Map([...light, ...darkMedia, ...contrastMore])],
];

describe("token contrast (WCAG 2.x)", () => {
  for (const [name, theme] of themes) {
    describe(name, () => {
      it.each(pairs)("%s on %s >= %f", (fg, bg, min) => {
        expect(ratio(theme, fg, bg), `${fg} on ${bg}`).toBeGreaterThanOrEqual(min);
      });
    });
  }

  it("the explicit data-theme=dark block repeats the media-query dark values", () => {
    const tokens = new Set(pairs.flatMap(([fg, bg]) => [fg, bg]));
    for (const t of tokens) {
      expect(darkAttr.get(t), t).toBe(darkMedia.get(t));
    }
  });
});
