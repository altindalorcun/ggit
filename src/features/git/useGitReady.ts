import { useEffect } from "react";
import { create } from "zustand";
import type { AppInfo } from "../../ipc/bindings/AppInfo";
import type { GitStatus } from "../../ipc/bindings/GitStatus";
import { appInfo, reprobeGit } from "../../ipc/commands";

/** `git version 2.24.1 (Apple Git-1)` → `2.24.1`. */
export function gitVersionNumber(raw: string | null): string {
  const rest = (raw ?? "").trim().replace(/^git version\s+/, "");
  return rest.split(/\s+/)[0] ?? "";
}

/** Re-check delays while the backend is still probing git; the last one repeats. */
const PROBE_BACKOFF_MS = [250, 500, 1000, 2000] as const;

interface GitReadyState {
  status: GitStatus;
  version: string | null;
}

const useGitReadyStore = create<GitReadyState>(() => ({ status: "probing", version: null }));

let started = false;
let attempt = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
/** Mounted `useGitReady` users; the backoff only runs while there is one. */
let subscribers = 0;
/** An `appInfo()`/`reprobeGit()` answer is on its way. */
let reading = false;
/** Bumped on every (re)start, so a superseded `appInfo()` answer is dropped. */
let epoch = 0;

function apply(info: AppInfo, at: number) {
  if (at !== epoch) return;
  useGitReadyStore.setState({ status: info.gitStatus, version: info.gitVersion });
  // Still probing: check again later, but only while someone is looking.
  if (info.gitStatus !== "probing" || subscribers === 0) return;
  const delay = PROBE_BACKOFF_MS[Math.min(attempt, PROBE_BACKOFF_MS.length - 1)];
  attempt += 1;
  timer = setTimeout(() => {
    timer = undefined;
    read(appInfo);
  }, delay);
}

function read(fetchInfo: () => Promise<AppInfo>) {
  const at = epoch;
  reading = true;
  fetchInfo().then(
    (info) => {
      if (at === epoch) reading = false;
      apply(info, at);
    },
    (error: unknown) => {
      if (at !== epoch) return;
      reading = false;
      // No answer at all: report git as unusable; Retry re-probes.
      console.error("ggit: could not read git status", error);
      useGitReadyStore.setState({ status: "missing", version: null });
    },
  );
}

function stopTimer() {
  clearTimeout(timer);
  timer = undefined;
}

function restart(fetchInfo: () => Promise<AppInfo>) {
  stopTimer();
  epoch += 1;
  attempt = 0;
  read(fetchInfo);
}

/** Re-runs the git probe (e.g. after installing git) and follows it until it settles. */
export function retryGitProbe(): void {
  started = true;
  useGitReadyStore.setState({ status: "probing" });
  restart(reprobeGit);
}

/** Test helper: back to the never-read state. */
export function resetGitReadiness(): void {
  stopTimer();
  started = false;
  reading = false;
  epoch += 1;
  attempt = 0;
  useGitReadyStore.setState({ status: "probing", version: null });
}

/** Synchronous check for code outside React (e.g. an action about to run). */
export function isGitReady(): boolean {
  return useGitReadyStore.getState().status === "ready";
}

/**
 * Git readiness, shared app-wide. Reads `appInfo()` once (on the first mount), and
 * re-reads it only while the backend is still probing (250 ms, 500 ms, 1 s, then every
 * 2 s) or after `retry()`. Nothing polls once git is ready or missing, nor while no
 * component uses it: the backoff stops with the last unmount and, if git is still
 * probing, starts over on the next mount.
 */
export function useGitReady() {
  const status = useGitReadyStore((s) => s.status);
  const version = useGitReadyStore((s) => s.version);

  useEffect(() => {
    subscribers += 1;
    if (!started) {
      started = true;
      restart(appInfo);
    } else if (
      useGitReadyStore.getState().status === "probing" &&
      timer === undefined &&
      !reading
    ) {
      restart(appInfo);
    }
    return () => {
      subscribers -= 1;
      if (subscribers === 0) stopTimer();
    };
  }, []);

  return { status, version, ready: status === "ready", retry: retryGitProbe };
}
