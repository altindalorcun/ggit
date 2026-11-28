import type { Language } from "./i18n";

export interface BootstrapDeps {
  getLocale(): Promise<string | null>;
  init(osLocale: string | null, override?: Language | null): Promise<unknown>;
  render(): void;
}

/**
 * Starts the app. Localization must never keep the window blank: if i18n fails to
 * initialize, log it, retry in English, and render regardless.
 */
export async function bootstrap({ getLocale, init, render }: BootstrapDeps): Promise<void> {
  try {
    await init(await getLocale());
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
