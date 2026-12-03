import { useEffect, useState } from "react";
import type { UrlCheck } from "../../ipc/bindings/UrlCheck";
import { checkUrl } from "../../ipc/repo";
import { REF_NAME_DEBOUNCE_MS } from "../branches/useRefNameCheck";

/** The latest `check_url` answer, and the URL it was for. */
export interface Checked {
  url: string;
  check: UrlCheck | null;
}

/**
 * Live `check_url` for `url` (debounced; only the latest answer counts). `null` while the
 * answer for this URL is pending; a failed check counts as passing (planning checks again).
 */
export function useUrlCheck(
  url: string,
  enabled: boolean,
): { latest: Checked | null; ok: boolean | null } {
  const [latest, setLatest] = useState<Checked | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    const timer = setTimeout(() => {
      checkUrl(url).then(
        (check) => {
          if (current) setLatest({ url, check });
        },
        () => {
          if (current) setLatest({ url, check: null });
        },
      );
    }, REF_NAME_DEBOUNCE_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [url, enabled]);
  const ok = latest?.url === url ? (latest.check?.ok ?? true) : null;
  return { latest, ok };
}
