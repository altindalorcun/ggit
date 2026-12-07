import type { Language } from "./i18n";
import { applyTheme as applyThemeDefault } from "./features/settings/appearance";
import type { LanguageSetting, ThemeSetting } from "./features/settings/store";
import { useSettings } from "./features/settings/store";

export interface BootstrapDeps {
  getLocale(): Promise<string | null>;
  init(osLocale: string | null, override?: Language | null): Promise<unknown>;
  render(): void;
  /** The saved settings (default: the store, which `localStorage` hydrates synchronously). */
  getSettings?(): { language: LanguageSetting; theme: ThemeSetting };
  applyTheme?(theme: ThemeSetting): void;
}

/**
 * Starts the app. Localization must never keep the window blank: if i18n fails to
 * initialize, log it, retry in English, and render regardless.
 */
export async function bootstrap({
  getLocale,
  init,
  render,
  getSettings = () => useSettings.getState(),
  applyTheme = applyThemeDefault,
}: BootstrapDeps): Promise<void> {
  const { language, theme } = getSettings();
  // Before the first paint, so a saved theme never flashes the other one.
  applyTheme(theme);
  try {
    const os = await getLocale();
    // The saved language is set before React renders: no flash of the other language.
    if (language === "system") await init(os);
    else await init(os, language);
  } catch (error) {
    console.error("ggit: i18n init failed, falling back to English", error);
    try {
      await init(null, "en");
    } catch (fallbackError) {
      console.error("ggit: English fallback failed; rendering untranslated keys", fallbackError);
    }
  }
  render();
}
