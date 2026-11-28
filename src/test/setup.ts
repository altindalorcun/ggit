import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

// `globals: false` means Testing Library cannot register its own auto-cleanup.
afterEach(() => {
  cleanup();
});

// jsdom lacks ResizeObserver; Radix (floating UI sizing) requires it.
if (!("ResizeObserver" in globalThis)) {
  class ResizeObserverStub implements ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  globalThis.ResizeObserver = ResizeObserverStub;
}

// jsdom does not implement scrolling; Motion restores scroll after measuring `height: auto`.
window.scrollTo = () => {};

// jsdom has no canvas backend (and logs "Not implemented" on getContext): report none.
HTMLCanvasElement.prototype.getContext = (() =>
  null) as typeof HTMLCanvasElement.prototype.getContext;
