import { QueryClientProvider } from "@tanstack/react-query";
import { useEffect } from "react";
import i18next from "i18next";
import { useTranslation } from "react-i18next";
import { installAppMenu } from "./app/appMenu";
import { AppShell } from "./app/AppShell";
import { queryClient } from "./app/queryClient";
import { ErrorBoundary } from "./app/ErrorBoundary";
import { Toaster, TooltipProvider } from "./design/primitives";
import { GitActionHost } from "./features/actions/GitActionHost";
import { SettingsDialogHost } from "./features/settings/SettingsDialog";
import { useApplyAppearance } from "./features/settings/appearance";
import { IdentityDialogHost } from "./features/first-run/IdentityDialog";
import { useCommandLog } from "./features/command-log/store";
import { AskpassDialog } from "./features/remotes/AskpassDialog";
import { useNetworkOpEvents } from "./features/remotes/useNetworkOps";
import { useRepoEvents } from "./features/repo/useRepoEvents";
import { commandLogBacklog } from "./ipc/commands";
import { onCommandLog } from "./ipc/events";

/** Subscribes once to backend command-log events for the lifetime of the app. */
function useCommandLogEvents() {
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    onCommandLog((entry) => useCommandLog.getState().append(entry))
      .then(async (fn) => {
        // Unmounted before the subscription resolved: release it right away.
        if (disposed) {
          fn();
          return;
        }
        unlisten = fn;
        // Subscribed first, so nothing is missed; the backlog covers entries emitted earlier
        // (e.g. the startup `git --version`). The store dedupes by id.
        const backlog = await commandLogBacklog();
        if (!disposed && Array.isArray(backlog)) useCommandLog.getState().merge(backlog);
      })
      .catch((error: unknown) => {
        console.error("ggit: could not subscribe to the Command Log", error);
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);
}

/** Installs the macOS menu bar, and rebuilds it when the language changes. */
function useAppMenu() {
  useEffect(() => {
    const install = () => void installAppMenu(i18next.t.bind(i18next));
    install();
    i18next.on("languageChanged", install);
    return () => i18next.off("languageChanged", install);
  }, []);
}

function App() {
  const { t } = useTranslation();
  useCommandLogEvents();
  useRepoEvents();
  useNetworkOpEvents();
  useApplyAppearance();
  useAppMenu();
  return (
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <AppShell />
          <GitActionHost />
          <AskpassDialog />
          <SettingsDialogHost />
          <IdentityDialogHost />
          <Toaster dismissLabel={t("common.dismiss")} />
        </TooltipProvider>
      </QueryClientProvider>
    </ErrorBoundary>
  );
}

export default App;
