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

let pausedUntil = 0;
let refusals = 0;
let queue: Promise<unknown> = Promise.resolve();

export function monitoringPausedUntil(now: number = Date.now()): number | null {
  return now < pausedUntil ? pausedUntil : null;
}

export function recordRefused(now: number = Date.now()): number {
  pausedUntil = now + Math.min(FIRST_PAUSE_MS * 2 ** refusals, MAX_PAUSE_MS);
  refusals++;
  return pausedUntil;
}

export function recordAccepted(): void {
  refusals = 0;
}

/** Run `task` after every poll that was queued before it has finished. */
export function oneAtATime<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task);
  queue = run.catch(() => {});
  return run;
}

/** Test helper. */
export function _resetResyPace(): void {
  pausedUntil = 0;
  refusals = 0;
  queue = Promise.resolve();
}
