import i18next, { type i18n } from "i18next";
import { initReactI18next } from "react-i18next";
import en from "./locales/en.json";
import tr from "./locales/tr.json";

export type Language = "en" | "tr";

export function resolveLanguage(osLocale: string | null, override?: Language | null): Language {
  if (override) return override;
  const primary = osLocale?.split(/[-_]/)[0]?.toLowerCase();
  return primary === "tr" ? "tr" : "en";
}

function syncDocumentLang(lng: string) {
  document.documentElement.lang = lng;
}

/** Switches the UI language to what `setting` says (`system` follows `osLocale`). */
export async function applyLanguage(
  setting: "system" | Language,
  osLocale: string | null,
): Promise<void> {
  await i18next.changeLanguage(resolveLanguage(osLocale, setting === "system" ? null : setting));
}

export async function initI18n(osLocale: string | null, override?: Language | null): Promise<i18n> {
  await i18next.use(initReactI18next).init({
    lng: resolveLanguage(osLocale, override),
    fallbackLng: "en",
    resources: { en: { translation: en }, tr: { translation: tr } },
    interpolation: { escapeValue: false },
  });
  syncDocumentLang(i18next.language);
  // `off` first: initI18n may run more than once (tests, English fallback).
  i18next.off("languageChanged", syncDocumentLang);
  i18next.on("languageChanged", syncDocumentLang);
  return i18next;
}
