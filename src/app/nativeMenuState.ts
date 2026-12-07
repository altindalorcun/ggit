import { create } from "zustand";

interface NativeMenuState {
  /** True once the native menu bar is installed: it then owns ⌘K, ⌘J and ⌘,. */
  installed: boolean;
}

/** Whether the macOS menu bar was installed; decides who handles the menu's shortcuts. */
export const useNativeMenu = create<NativeMenuState>(() => ({ installed: false }));
