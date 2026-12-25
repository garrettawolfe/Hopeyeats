/**
 * Browser-side writes to /api/watch. They live outside React on purpose: moving
 * to another tab of the app unmounts the page, and a change the server books
 * by must still arrive, be retried, and be reported if it does not.
 */

import { apiFetch } from "@/lib/clientApi";
import { mergeWatchChanges, type WatchChange, type WatchSettings } from "@/lib/watchSettings";

export interface PlatformStatus {
  watching: number;
  checked: number;
  lastOkAt: number | null;
}

export interface BackgroundAlertStatus extends Partial<WatchSettings> {
  available?: boolean;
  enabled: boolean;
  quiet?: boolean;
  resy?: PlatformStatus & { pausedUntil: number | null };
  sevenrooms?: PlatformStatus;
  unsupported?: string[];
  /** where the server may book for this person; null = it books nothing */
  booking?: { restaurantIds: string[] } | null;
  error?: string;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const RETRY_AFTER_MS = [1000, 2000, 4000];

let pending = 0;
let finished = 0;
/** Changes whenever a write starts or ends: a status read across that moment is out of date. */
export const writeMark = () => `${pending}:${finished}`;
export const writesPending = () => pending > 0;

export async function callWatch(method: "GET" | "PUT" | "PATCH" | "DELETE" | "POST", body?: unknown): Promise<BackgroundAlertStatus> {
  const write = method !== "GET";
  if (write) pending++;
  try {
    const res = await apiFetch("/api/watch", {
      method,
      keepalive: write, // still goes out if the page closes right after
      ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
    const data = await res.json().catch(() => ({}));
    return res.ok ? data : { ...data, error: data.error ?? `Request failed (HTTP ${res.status}).` };
  } catch {
    return { enabled: false, error: "Could not reach the server." };
  } finally {
    if (write) {
      pending--;
      finished++;
    }
  }
}

/** Send one change now and keep trying for a few seconds. Returns the last answer. */
export async function patchWatchNow(change: Record<string, unknown>): Promise<BackgroundAlertStatus> {
  let result = await callWatch("PATCH", change);
  for (const ms of RETRY_AFTER_MS) {
    if (!result.error) break;
    await wait(ms);
    result = await callWatch("PATCH", change);
  }
  return result;
}

// Problems found while no page is there to show them wait for the next one.
let listener: ((text: string) => void) | null = null;
let undelivered: string[] = [];
export function reportProblem(text: string): void {
  if (listener) listener(text);
  else undelivered.push(text);
}
export function onWatchProblem(show: (text: string) => void): () => void {
  listener = show;
  undelivered.forEach(show);
  undelivered = [];
  return () => {
    if (listener === show) listener = null;
  };
}

let unfinished: WatchChange | null = null;
let latestSave = 0;

/**
 * Save a settings change; the person is told if it never arrives. A change made
 * while an earlier one is still being retried takes it over, so an old value can
 * never land on top of a newer one. Returns null when that happened.
 */
export async function saveChange(change: WatchChange): Promise<BackgroundAlertStatus | null> {
  const id = ++latestSave;
  const all = mergeWatchChanges(unfinished, change);
  unfinished = all;
  let result = await callWatch("PATCH", all);
  for (const ms of RETRY_AFTER_MS) {
    if (!result.error || id !== latestSave) break;
    await wait(ms);
    if (id !== latestSave) break;
    result = await callWatch("PATCH", all);
  }
  if (id !== latestSave) return null;
  unfinished = null;
  if (result.error) reportProblem(`The server still uses your previous settings: ${result.error} Open Settings to save them again.`);
  return result;
}
