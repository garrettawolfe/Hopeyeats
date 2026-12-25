/** Background-alert settings and memory, per signed-in name, in Redis. */

import { restaurants } from "@/data/restaurants";
import { isValidNtfyTopic } from "@/lib/notifications";
import { parseTime24 } from "@/lib/nyTime";
import { getRedis, requireRedis } from "@/lib/redis";
import type { TimeFilters } from "@/lib/slotFilters";
import type { WatchMemory } from "@/lib/watchDiff";

export interface WatchConfig {
  owner: string;
  topic: string;
  restaurantIds: string[];
  partySize: number;
  filters: TimeFilters;
  updatedAt: string;
}

const CONFIGS = "wolfepack:watch:configs";
const memoryKey = (owner: string) => `wolfepack:watch:memory:${owner}`;
const LEADER = "wolfepack:watch:leader";

const DAYS = new Set(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]);
const known = new Set(restaurants.map((r) => r.id));

/** Validate settings sent by the browser. Returns an error message fit to show. */
export function parseWatchConfig(owner: string, body: unknown): { ok: true; config: WatchConfig } | { ok: false; error: string } {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  if (!isValidNtfyTopic(b.topic)) return { ok: false, error: "Enter an ntfy topic name first (letters, numbers, - and _)." };
  if (b.topic.length < 8) return { ok: false, error: "Use a longer topic name (at least 8 characters) so nobody can guess it." };
  const partySize = Number(b.partySize);
  if (!Number.isInteger(partySize) || partySize < 1 || partySize > 10) return { ok: false, error: "Party size must be between 1 and 10." };
  if (!Array.isArray(b.restaurantIds)) return { ok: false, error: "restaurantIds is required." };
  const restaurantIds = [...new Set(b.restaurantIds)].filter((id): id is string => typeof id === "string" && known.has(id));

  const f = (b.filters && typeof b.filters === "object" ? b.filters : {}) as TimeFilters;
  const preferredDays = Array.isArray(f.preferredDays) ? [...new Set(f.preferredDays)].filter((d) => DAYS.has(d)).sort() : [];
  const dayTimeWindows: NonNullable<TimeFilters["dayTimeWindows"]> = {};
  for (const day of preferredDays) {
    const w = f.dayTimeWindows?.[day];
    if (w && parseTime24(w.start) && parseTime24(w.end)) dayTimeWindows[day] = { start: w.start, end: w.end };
  }
  const blackoutDates = Array.isArray(f.blackoutDates)
    ? f.blackoutDates.filter((d) => typeof d?.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d.date)).slice(0, 200).map((d) => ({ date: d.date }))
    : [];
  return {
    ok: true,
    config: { owner, topic: b.topic, restaurantIds, partySize, filters: { preferredDays, dayTimeWindows, blackoutDates }, updatedAt: new Date().toISOString() },
  };
}

/** Unattended booking needs at least one chosen day; each day then has a bounded window. */
export function canAutoBook(config: WatchConfig): boolean {
  return (config.filters.preferredDays ?? []).length > 0;
}

/** Changes that make old memory meaningless (a different party size sees different tables). */
export function signatureOf(config: WatchConfig): string {
  return JSON.stringify([config.partySize, config.filters]);
}

export async function saveWatch(config: WatchConfig): Promise<void> {
  await requireRedis().hset(CONFIGS, { [config.owner]: config });
}

const queues = new Map<string, Promise<unknown>>();

/**
 * Run changes to one person's alert and booking settings one after another, in
 * the order they arrived. Each reads, checks and rewrites the settings, so two at
 * once could undo each other. (One server process, so a queue in memory is enough.)
 */
export function inTurn<T>(owner: string, change: () => Promise<T>): Promise<T> {
  const run = (queues.get(owner) ?? Promise.resolve()).then(change, change);
  const done = run.catch(() => {}).then(() => {
    if (queues.get(owner) === done) queues.delete(owner);
  });
  queues.set(owner, done);
  return run;
}

/**
 * Apply only what one device changed, so that a second device with other
 * preferences does not replace the rest. Returns null when alerts are off:
 * a late save must never turn them back on.
 */
export async function patchWatch(owner: string, body: unknown): Promise<{ ok: true; config: WatchConfig } | { ok: false; error: string } | null> {
  const current = await getWatch(owner);
  if (!current) return null;
  const p = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const ids = new Set(current.restaurantIds);
  if (Array.isArray(p.removeRestaurants)) for (const id of p.removeRestaurants) ids.delete(id);
  if (Array.isArray(p.addRestaurants)) for (const id of p.addRestaurants) ids.add(id);
  const parsed = parseWatchConfig(owner, {
    topic: p.topic ?? current.topic,
    partySize: p.partySize ?? current.partySize,
    restaurantIds: [...ids],
    filters: { ...current.filters, ...((p.filters as object | undefined) ?? {}) },
  });
  if (parsed.ok) await saveWatch(parsed.config);
  return parsed;
}

export async function removeWatch(owner: string): Promise<void> {
  const r = requireRedis();
  await r.hdel(CONFIGS, owner);
  await r.del(memoryKey(owner));
}

export async function getWatch(owner: string): Promise<WatchConfig | null> {
  return (await getRedis()?.hget<WatchConfig>(CONFIGS, owner)) ?? null;
}

export async function listWatches(): Promise<WatchConfig[]> {
  return Object.values((await getRedis()?.hgetall<Record<string, WatchConfig>>(CONFIGS)) ?? {});
}

export async function loadMemory(owner: string): Promise<Record<string, WatchMemory>> {
  return (await getRedis()?.hgetall<Record<string, WatchMemory>>(memoryKey(owner))) ?? {};
}

export async function saveMemory(owner: string, changed: Record<string, WatchMemory>): Promise<void> {
  if (Object.keys(changed).length > 0) await requireRedis().hset(memoryKey(owner), changed as unknown as Record<string, unknown>);
}

/** Only one server process does each round, e.g. while a deploy briefly runs two. */
export async function claimRound(seconds: number): Promise<boolean> {
  const result = await requireRedis().set(LEADER, new Date().toISOString(), { nx: true, ex: seconds });
  return result === "OK" || result === true;
}
