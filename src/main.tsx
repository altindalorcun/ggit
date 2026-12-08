import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { installGlobalErrorLogging } from "./app/diagnostics";
import { bootstrap } from "./bootstrap";
import { isMac } from "./design/platform";
import { restoreTabs } from "./features/repo/restore";
import { osLocale } from "./features/settings/appearance";
import { initI18n } from "./i18n";
import "./design/tokens.css";
import "./design/global.css";

installGlobalErrorLogging();

// macOS draws a vibrancy material behind a transparent webview (see tauri.macos.conf.json).
if (isMac()) document.documentElement.dataset.platform = "mac";

bootstrap({
  getLocale: osLocale,
  init: initI18n,
  render: () => {
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
      <React.StrictMode>
        <App />
      </React.StrictMode>,
    );
    // Once per app start, after i18n init (toasts are translated); outside StrictMode's double effects.
    restoreTabs().catch((error: unknown) => {
      console.error("ggit: could not restore tabs", error);
    });
  },
}).catch((error: unknown) => {
  console.error("ggit: failed to start", error);
});
