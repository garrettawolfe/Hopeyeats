/**
 * Learns when each restaurant releases a new date, by noticing between which
 * two checks its booking window grew. Costs no extra requests: it only looks at
 * what the background watcher reads anyway.
 */

import { addDays, nyTimeString } from "@/lib/nyTime";
import { getRedis, requireRedis } from "@/lib/redis";

const KEY = "wolfepack:drops";
const KEEP = 6;
/** A gap longer than this between checks (overnight, a refusal) says too little. */
const MAX_GAP_MS = 45 * 60 * 1000;

export interface SeenDrop {
  /** the date that opened */
  date: string;
  /** it was not there at `after` and was there at `before` (ms) */
  after: number;
  before: number;
}

export interface DropRecord {
  /** last date that could be booked, and when that was last seen */
  end: string;
  at: number;
  drops: SeenDrop[];
}

/** Fold in one look at a booking window. */
export function noteWindow(record: DropRecord | undefined, end: string, now: number): DropRecord {
  if (!record) return { end, at: now, drops: [] };
  // Only a window that grew by exactly the next day is a release we can time.
  const released = end === addDays(record.end, 1) && now - record.at <= MAX_GAP_MS;
  return {
    // Never move back: a sold-out or hidden last day must not make its return look like a release.
    end: end > record.end ? end : record.end,
    at: now,
    drops: released ? [...record.drops, { date: end, after: record.at, before: now }].slice(-KEEP) : record.drops,
  };
}

/** The one round time (:00 or :30, New York) inside a drop's gap, or null if there are none or several. */
export function roundTimeIn(drop: SeenDrop): string | null {
  const HALF_HOUR = 30 * 60 * 1000;
  const mark = Math.floor(drop.before / HALF_HOUR) * HALF_HOUR;
  if (mark <= drop.after || mark - HALF_HOUR > drop.after) return null;
  return nyTimeString(new Date(mark));
}

export interface ObservedDropTime {
  /** "HH:MM" New York */
  time: string;
  /** on how many days it was seen, out of how many timed releases */
  seen: number;
  of: number;
}

/** The usual release time, when the timed releases agree on one. */
export function observedDropTime(record: DropRecord | undefined): ObservedDropTime | null {
  const times = (record?.drops ?? []).map(roundTimeIn).filter((t): t is string => t !== null);
  if (times.length === 0) return null;
  const count = new Map<string, number>();
  for (const t of times) count.set(t, (count.get(t) ?? 0) + 1);
  const [time, seen] = [...count.entries()].sort((a, b) => b[1] - a[1])[0];
  return seen * 2 > times.length ? { time, seen, of: times.length } : null;
}

export async function loadDropRecords(): Promise<Record<string, DropRecord>> {
  return (await getRedis()?.hgetall<Record<string, DropRecord>>(KEY)) ?? {};
}

export async function saveDropRecords(changed: Record<string, DropRecord>): Promise<void> {
  if (Object.keys(changed).length > 0) await requireRedis().hset(KEY, changed as unknown as Record<string, unknown>);
}
