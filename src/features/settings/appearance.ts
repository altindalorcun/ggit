import { locale } from "@tauri-apps/plugin-os";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect, useRef } from "react";
import { applyLanguage } from "../../i18n";
import { useSettings } from "./store";
import type { ThemeSetting } from "./store";

let warned = false;
function warnOnce(error: unknown) {
  if (warned) return;
  warned = true;
  console.warn("ggit: could not set the window theme", error);
}

/**
 * Applies the theme: `<html data-theme>` (removed for "system", which follows the OS) and
 * the native window's theme (`null` = follow the system). A platform without window
 * theming is tolerated: the page theme still changes.
 */
export function applyTheme(theme: ThemeSetting): void {
  const root = document.documentElement;
  if (theme === "system") delete root.dataset.theme;
  else root.dataset.theme = theme;
  try {
    void Promise.resolve(getCurrentWindow().setTheme(theme === "system" ? null : theme)).catch(
      warnOnce,
    );
  } catch (error) {
    warnOnce(error);
  }
}

let cachedLocale: Promise<string | null> | null = null;

/** The OS locale (falls back to the browser's), read once. */
export function osLocale(): Promise<string | null> {
  cachedLocale ??= (async () => {
    try {
      return (await locale()) ?? navigator.language;
    } catch {
      return navigator.language;
    }
  })();
  return cachedLocale;
}

/**
 * Keeps the page's theme and the UI language in step with the settings. Mount once. The
 * first render applies nothing: `bootstrap` already set both from the saved settings.
 */
export function useApplyAppearance(): void {
  const theme = useSettings((s) => s.theme);
  const language = useSettings((s) => s.language);
  const applied = useRef({ theme, language });
  useEffect(() => {
    if (applied.current.theme !== theme) applyTheme(theme);
    applied.current.theme = theme;
  }, [theme]);
  useEffect(() => {
    if (applied.current.language === language) return;
    applied.current.language = language;
    void osLocale().then((os) => applyLanguage(language, os));
  }, [language]);
}
