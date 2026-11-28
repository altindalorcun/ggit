import React from "react";
import ReactDOM from "react-dom/client";
import { locale } from "@tauri-apps/plugin-os";
import App from "./App";
import { bootstrap } from "./bootstrap";
import { isMac } from "./design/platform";
import { initI18n } from "./i18n";
import "./design/tokens.css";
import "./design/global.css";

async function osLocale(): Promise<string | null> {
  try {
    return (await locale()) ?? navigator.language;
  } catch {
    return navigator.language;
  }
}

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
  },
}).catch((error: unknown) => {
  console.error("ggit: failed to start", error);
});
