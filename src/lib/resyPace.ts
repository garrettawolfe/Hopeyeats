/**
 * Keeps live monitoring polite. Resy refuses this server when it is asked too
 * much too fast, and a refusal also hurts booking, which comes from the same
 * address. So: one poll at a time across all tabs and users, and when Resy
 * refuses, monitoring stops asking entirely for a while (longer each time).
 *
 * Scheduled snipes do not use this: they are rare and time-critical.
 */

const FIRST_PAUSE_MS = 10 * 60 * 1000;
const MAX_PAUSE_MS = 60 * 60 * 1000;

interface PaceState {
  pausedUntil: number;
  refusals: number;
  queue: Promise<unknown>;
}

// On globalThis because the background watcher (instrumentation) and the API
// routes are separate bundles: plain module variables would not be shared.
const store = globalThis as unknown as { __hopeyeatsResyPace?: PaceState };
const state: PaceState = (store.__hopeyeatsResyPace ??= { pausedUntil: 0, refusals: 0, queue: Promise.resolve() });

export function monitoringPausedUntil(now: number = Date.now()): number | null {
  return now < state.pausedUntil ? state.pausedUntil : null;
}

export function recordRefused(now: number = Date.now()): number {
  state.pausedUntil = now + Math.min(FIRST_PAUSE_MS * 2 ** state.refusals, MAX_PAUSE_MS);
  state.refusals++;
  return state.pausedUntil;
}

export function recordAccepted(): void {
  state.refusals = 0;
}

/** Run `task` after every poll that was queued before it has finished. */
export function oneAtATime<T>(task: () => Promise<T>): Promise<T> {
  const run = state.queue.then(task, task);
  state.queue = run.catch(() => {});
  return run;
}

/** Test helper. */
export function _resetResyPace(): void {
  state.pausedUntil = 0;
  state.refusals = 0;
  state.queue = Promise.resolve();
}
