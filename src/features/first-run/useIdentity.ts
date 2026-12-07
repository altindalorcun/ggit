import { useQuery } from "@tanstack/react-query";
import { create } from "zustand";
import type { Identity } from "../../ipc/bindings/Identity";
import { getIdentity } from "../../ipc/commands";

export const IDENTITY_KEY = ["identity"] as const;

/** Name and email both set: what a commit needs. */
export function isIdentityComplete(identity: Identity | undefined): boolean {
  return (
    identity !== undefined &&
    (identity.name ?? "").trim() !== "" &&
    (identity.email ?? "").trim() !== ""
  );
}

/**
 * The global Git identity (`user.name`, `user.email`), read through the backend. Only
 * ggit's own writes change it, and each one invalidates this query.
 */
export function useIdentity(): {
  identity: Identity | undefined;
  complete: boolean;
  refetch(): void;
} {
  const query = useQuery({ queryKey: IDENTITY_KEY, queryFn: getIdentity });
  return {
    identity: query.data,
    complete: isIdentityComplete(query.data),
    refetch: () => void query.refetch(),
  };
}

interface IdentityDialogState {
  open: boolean;
  /** Runs once, after the identity was saved. */
  onSaved: (() => void) | null;
  show(onSaved?: () => void): void;
  hide(): void;
  /** The dialog saved the identity: tell whoever opened it, and close. */
  saved(): void;
}

/** Whether the Identity dialog is open; the composer, the setup step and Settings share one. */
export const useIdentityDialog = create<IdentityDialogState>((set, get) => ({
  open: false,
  onSaved: null,
  show: (onSaved) => set({ open: true, onSaved: onSaved ?? null }),
  hide: () => set({ open: false, onSaved: null }),
  saved: () => {
    const { onSaved } = get();
    set({ open: false, onSaved: null });
    onSaved?.();
  },
}));
