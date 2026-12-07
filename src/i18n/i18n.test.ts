import { describe, expect, it } from "vitest";
import en from "./locales/en.json";
import tr from "./locales/tr.json";
import { initI18n, resolveLanguage } from "./index";
import { missionCopyKeys, TUTORIAL_HINTS } from "../features/tutorial/missionCopy";
import { MISSIONS } from "../features/tutorial/missions";

function keys(obj: Record<string, unknown>, prefix = ""): string[] {
  return Object.entries(obj).flatMap(([k, v]) =>
    typeof v === "object" && v !== null
      ? keys(v as Record<string, unknown>, `${prefix}${k}.`)
      : [`${prefix}${k}`],
  );
}

describe("resolveLanguage", () => {
  it("maps Turkish locales to tr", () => {
    expect(resolveLanguage("tr-TR")).toBe("tr");
    expect(resolveLanguage("tr_TR")).toBe("tr");
    expect(resolveLanguage("tr")).toBe("tr");
  });
  it("falls back to en", () => {
    expect(resolveLanguage("de-DE")).toBe("en");
    expect(resolveLanguage(null)).toBe("en");
  });
  it("override wins", () => {
    expect(resolveLanguage("tr-TR", "en")).toBe("en");
    expect(resolveLanguage("en-US", "tr")).toBe("tr");
  });
});

describe("locales", () => {
  it("have identical key sets", () => {
    expect(keys(tr).sort()).toEqual(keys(en).sort());
  });
});

describe("Tutorial copy", () => {
  it("has every Mission's title, goal, steps and explanation, and every hint, in both locales", () => {
    const wanted = [
      ...MISSIONS.flatMap((id) => missionCopyKeys(id)),
      ...TUTORIAL_HINTS.map((hint) => `tutorial.hints.${hint}`),
    ];
    for (const locale of [en, tr]) {
      const missing = wanted.filter((k) => {
        const value: unknown = key(locale, k);
        return typeof value !== "string" || value.trim() === "";
      });
      expect(missing).toEqual([]);
    }
    // No stray steps beyond the counted ones.
    const stepKeys = keys(en).filter((k) => /^tutorial\.missions\.[^.]+\.steps\./.test(k));
    expect(stepKeys.sort()).toEqual(wanted.filter((k) => k.includes(".steps.")).sort());
  });
});

function key(obj: Record<string, unknown>, path: string): unknown {
  return path
    .split(".")
    .reduce<unknown>(
      (node, part) =>
        typeof node === "object" && node !== null
          ? (node as Record<string, unknown>)[part]
          : undefined,
      obj,
    );
}

/** Looks a key up by its dotted path. */
function valueAt(obj: Record<string, unknown>, key: string): unknown {
  return key
    .split(".")
    .reduce<unknown>((node, part) => (node as Record<string, unknown>)[part], obj);
}

describe("Turkish register", () => {
  // Prose (descriptions, hints, reasons, dialogs, errors, toasts) addresses the user as
  // "siz"; only buttons, menu titles and field labels stay short imperatives.
  const prose = keys(tr).filter((k) =>
    /(\.description|Hint|\.hint|\.reasons\.|\.errors\.|emptyHint|tutorial)/.test(k),
  );
  // Whole words only (`\b` is ASCII-only, and Turkish letters are not).
  const word = (alternatives: string) => new RegExp(`(?<!\\p{L})(${alternatives})(?!\\p{L})`, "u");
  const informal = [
    // Informal imperatives ending a clause: "seç.", "geç ve", "bitir ya da".
    new RegExp(
      "(?<!\\p{L})(seç|geç|ekle|çıkar|at|getir|dön|ara|oku|ver|kaldır|sil|başlat|öğren|kopyala|işaretle|bitir|koy|temizle|sıfırla)(\\.|$| ve | ya da )",
      "u",
    ),
    word("iptal et"),
    word("değişikliklerini|misin|Bilgisayarındaki|Yaptığın"),
  ];

  it("uses the formal register for prose", () => {
    expect(prose.length).toBeGreaterThan(40);
    const offenders = prose.filter((k) => {
      const value = String(valueAt(tr, k));
      return informal.some((re) => re.test(value));
    });
    expect(offenders).toEqual([]);
  });
});

describe("initI18n", () => {
  it("translates in the resolved language", async () => {
    const i18n = await initI18n("tr-TR");
    expect(i18n.t("welcome.openRepository")).toBe("Repoyu Aç");
    const en2 = await initI18n("en-US");
    expect(en2.t("welcome.openRepository")).toBe("Open Repository");
  });

  it("keeps <html lang> in sync with the language", async () => {
    const i18n = await initI18n("tr-TR");
    expect(document.documentElement.lang).toBe("tr");
    await i18n.changeLanguage("en");
    expect(document.documentElement.lang).toBe("en");
  });
});
