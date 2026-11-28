import React from "react";
import ReactDOM from "react-dom/client";
import { locale } from "@tauri-apps/plugin-os";
import App from "./App";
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

async function bootstrap() {
  await initI18n(await osLocale());
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}

void bootstrap();
