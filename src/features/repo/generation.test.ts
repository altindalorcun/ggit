import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetRepoGenerations, whenRepoRefreshed } from "./generation";
import { invalidateRepo } from "./invalidateRepo";

const REPO = "/r/gen";

/** An active status query whose next fetch finishes when the test says so. */
function watchedStatus(client: QueryClient) {
  let finish: () => void = () => {};
  const queryFn = vi.fn(
    () =>
      new Promise<string>((resolve) => {
        finish = () => resolve("fresh");
      }),
  );
  client.setQueryData(["status", REPO], "stale");
  const observer = new QueryObserver(client, {
    queryKey: ["status", REPO],
    queryFn,
    staleTime: Infinity,
  });
  const unsubscribe = observer.subscribe(() => {});
  return { finish: () => finish(), queryFn, unsubscribe };
}

const settledFlag = (promise: Promise<void>) => {
  const flag = { done: false };
  void promise.then(() => {
    flag.done = true;
  });
  return flag;
};

describe("whenRepoRefreshed", () => {
  beforeEach(() => resetRepoGenerations());
  afterEach(() => vi.useRealTimers());

  it("settles once repo-changed of that generation has refetched what it invalidated", async () => {
    const client = new QueryClient();
    const status = watchedStatus(client);
    const waited = settledFlag(whenRepoRefreshed(REPO, 5));

    invalidateRepo(REPO, { worktree: true, generation: 4 }, client);
    await vi.waitFor(() => expect(status.queryFn).toHaveBeenCalledTimes(1));
    status.finish();
    await new Promise((r) => setTimeout(r, 0));
    // An older event is not the write's refresh.
    expect(waited.done).toBe(false);

    invalidateRepo(REPO, { worktree: true, generation: 5 }, client);
    await vi.waitFor(() => expect(status.queryFn).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 0));
    expect(waited.done).toBe(false);
    status.finish();
    await vi.waitFor(() => expect(waited.done).toBe(true));
    status.unsubscribe();
  });

  it("joins a refresh that already started when the write's result arrives late", async () => {
    const client = new QueryClient();
    const status = watchedStatus(client);
    invalidateRepo(REPO, { worktree: true, generation: 6 }, client);
    const waited = settledFlag(whenRepoRefreshed(REPO, 6));
    await new Promise((r) => setTimeout(r, 0));
    expect(waited.done).toBe(false);
    status.finish();
    await vi.waitFor(() => expect(waited.done).toBe(true));
    status.unsubscribe();
  });

  it("gives up waiting after a while if no event comes", async () => {
    vi.useFakeTimers();
    const waited = settledFlag(whenRepoRefreshed(REPO, 9));
    await vi.advanceTimersByTimeAsync(100);
    expect(waited.done).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(waited.done).toBe(true);
  });
});
