import { QueryClientProvider } from "@tanstack/react-query";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { AppShell } from "./app/AppShell";
import { queryClient } from "./app/queryClient";
import { ErrorBoundary } from "./app/ErrorBoundary";
import { Toaster, TooltipProvider } from "./design/primitives";
import { GitActionHost } from "./features/actions/GitActionHost";
import { useCommandLog } from "./features/command-log/store";
import { useRepoEvents } from "./features/repo/useRepoEvents";
import { onCommandLog } from "./ipc/events";

/** Subscribes once to backend command-log events for the lifetime of the app. */
function useCommandLogEvents() {
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    onCommandLog((entry) => useCommandLog.getState().append(entry))
      .then((fn) => {
        // Unmounted before the subscription resolved: release it right away.
        if (disposed) fn();
        else unlisten = fn;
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

function App() {
  const { t } = useTranslation();
  useCommandLogEvents();
  useRepoEvents();
  return (
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <AppShell />
          <GitActionHost />
          <Toaster dismissLabel={t("common.dismiss")} />
        </TooltipProvider>
      </QueryClientProvider>
    </ErrorBoundary>
  );
}

export default App;
