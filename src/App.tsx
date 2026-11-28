import { useEffect } from "react";
import { AppShell } from "./app/AppShell";
import { TooltipProvider } from "./design/primitives";
import { useCommandLog } from "./features/command-log/store";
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
  useCommandLogEvents();
  return (
    <TooltipProvider>
      <AppShell />
    </TooltipProvider>
  );
}

export default App;
