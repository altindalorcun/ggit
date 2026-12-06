import { useEffect, useLayoutEffect, useRef } from "react";
import type { RefObject } from "react";
import type { ReturnFocus } from "../../design/primitives";

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    target.isContentEditable ||
    // jsdom and older engines lack isContentEditable: read the attribute as well.
    (target.closest("[contenteditable]")?.getAttribute("contenteditable") ?? "false") !== "false"
  );
}

/**
 * For a view laid over the graph (a diff, a conflict): Esc closes it (unless a dialog, a
 * text field or an IME owns it); it takes focus as it opens and hands it back to whatever
 * opened it as it closes. `returnTo`, when it holds a resolver as the view closes, names a
 * better place (e.g. the next conflicted file once this one was resolved); the opener
 * stays the fallback. Returns the ref for the view's (focusable) root element.
 */
export function useDiffFocus(
  onClose: () => void,
  returnTo?: RefObject<ReturnFocus | null>,
): RefObject<HTMLElement | null> {
  const viewRef = useRef<HTMLElement | null>(null);
  const latestClose = useRef(onClose);
  useLayoutEffect(() => {
    latestClose.current = onClose;
  });

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      // Dialogs and tooltips (Radix) prevent the Esc they consume; IME composition and
      // text fields own their Esc too.
      if (e.key !== "Escape" || e.defaultPrevented || e.repeat || e.isComposing) return;
      if (isEditable(e.target)) return;
      e.preventDefault();
      latestClose.current();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Take focus on open; hand it back to whatever opened the view when it closes.
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    viewRef.current?.focus({ preventScroll: true });
    return () => {
      // Read as the view closes, on purpose: the view sets it just before closing.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      const better = returnTo?.current?.() ?? null;
      if (better?.isConnected) better.focus({ preventScroll: true });
      else if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [returnTo]);

  return viewRef;
}
