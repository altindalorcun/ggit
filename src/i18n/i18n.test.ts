import { describe, expect, it } from "vitest";
import en from "./locales/en.json";
import tr from "./locales/tr.json";
import { initI18n, resolveLanguage } from "./index";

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
