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

interface LayoutState extends Sizes {
  setSize(region: LayoutRegion, px: number): void;
}

function clamp(region: LayoutRegion, px: number): number {
  const { min, max } = LAYOUT_LIMITS[region];
  return Math.round(Math.min(max, Math.max(min, px)));
}

export const useLayout = create<LayoutState>()(
  persist(
    (set) => ({
      sidebar: LAYOUT_LIMITS.sidebar.initial,
      detail: LAYOUT_LIMITS.detail.initial,
      commandLog: LAYOUT_LIMITS.commandLog.initial,
      setSize(region, px) {
        set({ [region]: clamp(region, px) } as Pick<Sizes, typeof region>);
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
