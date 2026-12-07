import { useQuery } from "@tanstack/react-query";
import { toIpcError } from "../../ipc/errors";
import type { MergetoolConfig } from "../../ipc/bindings/MergetoolConfig";
import { getMergetoolConfig } from "../../ipc/repo";
import { useSettings } from "../settings/store";
import { pickedMergetool } from "./mergetool";

/** The mergetool configuration's query key; invalidated with refs and config changes. */
export const mergetoolConfigKey = (repoId: string | null) => ["mergetoolConfig", repoId] as const;

/**
 * The external mergetool git would start for `repoId` (`merge.guitool`, else
 * `merge.tool`); `tool: null` when none is set.
 */
export function useMergetoolConfig(repoId: string | null) {
  return useQuery({
    queryKey: mergetoolConfigKey(repoId),
    queryFn: async () => {
      try {
        return await getMergetoolConfig(repoId ?? "");
      } catch (e) {
        throw toIpcError(e);
      }
    },
    enabled: repoId !== null,
  });
}

/**
 * The mergetool ggit will use: the one picked in Settings (known at once, whatever git's
 * config says), else git's own (`useMergetoolConfig`). `data` is undefined while that loads.
 */
export function useEffectiveMergetool(repoId: string | null) {
  const picked = pickedMergetool(useSettings((s) => s.mergetool));
  const config = useMergetoolConfig(repoId);
  if (picked !== null) {
    return { data: { tool: picked, gui: false } satisfies MergetoolConfig, error: null, picked };
  }
  return { data: config.data, error: config.error, picked };
}
