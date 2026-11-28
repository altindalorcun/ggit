import { QueryClient } from "@tanstack/react-query";

/**
 * Server-state client for IPC queries. Repo data only changes through our own commands,
 * so it never goes stale on its own: later phases invalidate explicitly. Retrying a
 * failed IPC call would just repeat the same local failure.
 */
export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, refetchOnWindowFocus: false } },
  });
}

export const queryClient = createQueryClient();
