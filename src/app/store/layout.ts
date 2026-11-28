import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

export const LAYOUT_STORAGE_KEY = "ggit.layout.v1";

export type LayoutRegion = "sidebar" | "detail" | "commandLog";

/** Pixel limits per resizable region (sidebar/detail are widths, commandLog a height). */
export const LAYOUT_LIMITS: Record<LayoutRegion, { min: number; max: number; initial: number }> = {
  sidebar: { min: 180, max: 420, initial: 240 },
  detail: { min: 280, max: 640, initial: 360 },
  commandLog: { min: 120, max: 560, initial: 220 },
};

type Sizes = Record<LayoutRegion, number>;

export interface Viewport {
  width: number;
  height: number;
}

/** The center column never gets narrower than this. */
export const MIN_MAIN_WIDTH = 360;
/** The content area above the Command Log never gets shorter than this. */
export const MIN_CONTENT_HEIGHT = 160;

function viewportNow(): Viewport {
  return { width: window.innerWidth, height: window.innerHeight };
}

/**
 * Largest size `region` may take in `viewport` given the other regions' current
 * sizes, never below the region's own minimum.
 */
export function maxForViewport(region: LayoutRegion, sizes: Sizes, viewport: Viewport): number {
  const { min, max } = LAYOUT_LIMITS[region];
  let room: number;
  if (region === "commandLog") room = viewport.height - MIN_CONTENT_HEIGHT;
  else {
    const other = region === "sidebar" ? sizes.detail : sizes.sidebar;
    room = viewport.width - MIN_MAIN_WIDTH - other;
  }
  return Math.max(min, Math.min(max, room));
}

/**
 * Shrinks `sizes` until they fit `viewport`: main keeps at least MIN_MAIN_WIDTH
 * and the content above the log at least MIN_CONTENT_HEIGHT. Detail gives way
 * before the sidebar. Pure; returns the same object when nothing changes.
 */
export function fitToViewport(sizes: Sizes, viewport: Viewport): Sizes {
  const sideRoom = viewport.width - MIN_MAIN_WIDTH;
  let detail = sizes.detail;
  let sidebar = sizes.sidebar;
  if (sidebar + detail > sideRoom) {
    detail = Math.max(LAYOUT_LIMITS.detail.min, sideRoom - sidebar);
    if (sidebar + detail > sideRoom) {
      sidebar = Math.max(LAYOUT_LIMITS.sidebar.min, sideRoom - detail);
    }
  }
  const commandLog = Math.min(
    sizes.commandLog,
    Math.max(LAYOUT_LIMITS.commandLog.min, viewport.height - MIN_CONTENT_HEIGHT),
  );
  if (detail === sizes.detail && sidebar === sizes.sidebar && commandLog === sizes.commandLog) {
    return sizes;
  }
  return { sidebar, detail, commandLog };
}

interface LayoutState extends Sizes {
  setSize(region: LayoutRegion, px: number): void;
  /** Re-clamps all sizes to the current window; call on mount and on resize. */
  fitToWindow(): void;
}

function clamp(region: LayoutRegion, px: number): number {
  const { min, max } = LAYOUT_LIMITS[region];
  return Math.round(Math.min(max, Math.max(min, px)));
}

export const useLayout = create<LayoutState>()(
  persist(
    (set, get) => ({
      sidebar: LAYOUT_LIMITS.sidebar.initial,
      detail: LAYOUT_LIMITS.detail.initial,
      commandLog: LAYOUT_LIMITS.commandLog.initial,
      setSize(region, px) {
        const { sidebar, detail, commandLog } = get();
        const cap = maxForViewport(region, { sidebar, detail, commandLog }, viewportNow());
        set({ [region]: Math.min(cap, clamp(region, px)) } as Pick<Sizes, typeof region>);
      },
      fitToWindow() {
        const { sidebar, detail, commandLog } = get();
        const sizes = { sidebar, detail, commandLog };
        const fitted = fitToViewport(sizes, viewportNow());
        if (fitted !== sizes) set(fitted);
      },
    }),
    {
      name: LAYOUT_STORAGE_KEY,
      version: 1,
      // createJSONStorage yields no storage when localStorage is unavailable; sizes then just aren't remembered.
      storage: createJSONStorage(() => localStorage),
      partialize: ({ sidebar, detail, commandLog }) => ({ sidebar, detail, commandLog }),
      merge: (persisted, current) => {
        const saved = (persisted ?? {}) as Partial<Sizes>;
        const out = { ...current };
        for (const region of Object.keys(LAYOUT_LIMITS) as LayoutRegion[]) {
          const v = saved[region];
          if (typeof v === "number" && Number.isFinite(v)) out[region] = clamp(region, v);
        }
        return out;
      },
    },
  ),
);
