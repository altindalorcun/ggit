import i18next, { type i18n } from "i18next";
import { initReactI18next } from "react-i18next";
import en from "./locales/en.json";
import tr from "./locales/tr.json";

export type Language = "en" | "tr";

export function resolveLanguage(
  osLocale: string | null,
  override?: Language | null,
): Language {
  if (override) return override;
  const primary = osLocale?.split(/[-_]/)[0]?.toLowerCase();
  return primary === "tr" ? "tr" : "en";
}

export async function initI18n(
  osLocale: string | null,
  override?: Language | null,
): Promise<i18n> {
  await i18next.use(initReactI18next).init({
    lng: resolveLanguage(osLocale, override),
    fallbackLng: "en",
    resources: { en: { translation: en }, tr: { translation: tr } },
    interpolation: { escapeValue: false },
  });
  return i18next;
}
