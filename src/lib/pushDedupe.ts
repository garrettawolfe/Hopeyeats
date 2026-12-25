/**
 * The open page and the background watcher can both spot the same table. This
 * makes sure one phone hears about it once, from whichever sees it first.
 * On globalThis because the two live in separate bundles of one process.
 */

const KEEP_MS = 60 * 60 * 1000;
const store = globalThis as unknown as { __hopeyeatsPushed?: Map<string, number> };
const pushed: Map<string, number> = (store.__hopeyeatsPushed ??= new Map());

export interface PushedTable {
  venue: string;
  partySize: number;
  date: string;
  time: string;
}

const keyFor = (topic: string, t: PushedTable) => `${topic}|${t.venue}|${t.partySize}|${t.date}|${t.time}`;

/** True the first time a table is claimed for a topic within the hour. */
export function claimPush(topic: string, table: PushedTable, now: number = Date.now()): boolean {
  if (pushed.size > 2000) for (const [k, at] of pushed) if (now - at > KEEP_MS) pushed.delete(k);
  const key = keyFor(topic, table);
  const at = pushed.get(key);
  if (at !== undefined && now - at < KEEP_MS) return false;
  pushed.set(key, now);
  return true;
}

/** The push did not go out: let it be tried again. */
export function releasePush(topic: string, table: PushedTable): void {
  pushed.delete(keyFor(topic, table));
}

/** Test helper. */
export function _resetPushDedupe(): void {
  pushed.clear();
}
