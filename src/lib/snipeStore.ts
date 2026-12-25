/**
 * Scheduled snipes, stored one-per-hash-field in Redis.
 *
 * Each snipe is its own field of one hash, so creating, updating or deleting a
 * snipe touches only that snipe. (The previous version read and rewrote one
 * big array, so two concurrent writers silently dropped each other's changes.)
 */

import { getRedis, requireRedis } from "@/lib/redis";

export interface SnipeNtfyConfig {
  topic: string;
  server?: string;
}

export type SnipeStatus = "waiting" | "running" | "completed" | "failed";

/** The full stored record. Contains a sealed credential: never send to a client. */
export interface StoredSnipe {
  id: string;
  /** userKey() of the profile that created it */
  owner: string;
  restaurantIds: string[];
  restaurantNames: string[];
  dates: string[];
  preferredTimes: string[];
  timeRadius: number;
  snipeWindowSeconds: number;
  partySize: number;
  /** "HH:MM" New York wall-clock time of the drop */
  dropTime: string;
  /** ISO instant of the drop */
  dropAt: string;
  /** Resy auth token, encrypted with sealSecret() */
  sealedAuthToken: string;
  status: SnipeStatus;
  result?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  qstashMessageId?: string;
  ntfy?: SnipeNtfyConfig;
}

/** What the browser is allowed to see. Built by allow-list, not by deleting fields. */
export interface PublicSnipe {
  id: string;
  restaurantIds: string[];
  restaurantNames: string[];
  dates: string[];
  preferredTimes: string[];
  timeRadius: number;
  snipeWindowSeconds: number;
  partySize: number;
  dropTime: string;
  dropAt: string;
  status: SnipeStatus;
  result?: string;
  createdAt: string;
  qstashScheduled: boolean;
  notifies: boolean;
}

export function toPublicSnipe(s: StoredSnipe): PublicSnipe {
  return {
    id: s.id,
    restaurantIds: s.restaurantIds,
    restaurantNames: s.restaurantNames,
    dates: s.dates,
    preferredTimes: s.preferredTimes,
    timeRadius: s.timeRadius,
    snipeWindowSeconds: s.snipeWindowSeconds,
    partySize: s.partySize,
    dropTime: s.dropTime,
    dropAt: s.dropAt,
    status: s.status,
    ...(s.result ? { result: s.result } : {}),
    createdAt: s.createdAt,
    qstashScheduled: Boolean(s.qstashMessageId),
    notifies: Boolean(s.ntfy?.topic),
  };
}

/** How long before the drop QStash calls us, so prep is finished when the clock strikes. */
export const SNIPE_LEAD_SECONDS = 45;

const SNIPES_HASH = "wolfepack:snipes:v2";
const LEGACY_SNIPES_KEY = "wolfepack:scheduled_snipes";
const RUN_LOCK_PREFIX = "wolfepack:snipe-run:";
const RUN_LOCK_TTL_SECONDS = 15 * 60;
const KEEP_FINISHED_MS = 7 * 24 * 60 * 60 * 1000;
const STUCK_RUNNING_MS = 30 * 60 * 1000;

export async function saveSnipe(snipe: StoredSnipe): Promise<void> {
  await requireRedis().hset(SNIPES_HASH, { [snipe.id]: snipe });
}

export async function getSnipe(id: string): Promise<StoredSnipe | null> {
  const r = getRedis();
  if (!r) return null;
  return (await r.hget<StoredSnipe>(SNIPES_HASH, id)) ?? null;
}

/**
 * Legacy records (one JSON array under one key) held plaintext tokens and, in
 * some cases, a Gmail app password. They cannot be run by the new scheduler
 * (their QStash messages carry a different payload), so the old key is simply
 * removed the first time the list is read.
 */
async function dropLegacyKey(): Promise<void> {
  const r = getRedis();
  if (!r) return;
  try {
    await r.del(LEGACY_SNIPES_KEY);
  } catch {
    /* best effort */
  }
}

let legacyDropped = false;

export async function listSnipes(owner?: string): Promise<StoredSnipe[]> {
  const r = getRedis();
  if (!r) return [];
  if (!legacyDropped) {
    legacyDropped = true;
    await dropLegacyKey();
  }
  const all = (await r.hgetall<Record<string, StoredSnipe>>(SNIPES_HASH)) ?? {};
  const list = Object.values(all).filter((s): s is StoredSnipe => Boolean(s && typeof s === "object" && s.id));
  const mine = owner ? list.filter((s) => s.owner === owner) : list;
  return mine.sort((a, b) => a.dropAt.localeCompare(b.dropAt));
}

/**
 * Merge a patch into one snipe. Returns false (and writes nothing) if the snipe
 * no longer exists, so a cancelled snipe is not resurrected by a late update.
 */
export async function updateSnipe(id: string, patch: Partial<StoredSnipe>): Promise<boolean> {
  const r = getRedis();
  if (!r) return false;
  const current = await r.hget<StoredSnipe>(SNIPES_HASH, id);
  if (!current) return false;
  await r.hset(SNIPES_HASH, { [id]: { ...current, ...patch, id } });
  return true;
}

export async function removeSnipe(id: string): Promise<void> {
  const r = getRedis();
  if (!r) return;
  await r.hdel(SNIPES_HASH, id);
}

/**
 * Atomically claim the right to run a snipe (SET NX). Exactly one caller wins,
 * so a QStash redelivery or a duplicate request can never start a second
 * booking run for the same snipe.
 */
export async function claimSnipeRun(id: string): Promise<boolean> {
  const result = await requireRedis().set(`${RUN_LOCK_PREFIX}${id}`, new Date().toISOString(), {
    nx: true,
    ex: RUN_LOCK_TTL_SECONDS,
  });
  return result === "OK" || result === true;
}

/**
 * Short lock shared by every snipe run: one account, one dining date, one
 * booking attempt at a time (two snipes for the same evening at the same drop).
 */
export async function claimBookingDate(accountKey: string, date: string): Promise<boolean> {
  const result = await requireRedis().set(`wolfepack:book-lock:${accountKey}:${date}`, "1", { nx: true, ex: 180 });
  return result === "OK" || result === true;
}

/** Remove finished snipes older than a week and mark long-stuck "running" ones failed. */
export async function cleanupSnipes(now: number = Date.now()): Promise<number> {
  const r = getRedis();
  if (!r) return 0;
  const all = (await r.hgetall<Record<string, StoredSnipe>>(SNIPES_HASH)) ?? {};
  let removed = 0;
  for (const s of Object.values(all)) {
    if (!s?.id) continue;
    const dropMs = new Date(s.dropAt ?? s.createdAt).getTime();
    if ((s.status === "completed" || s.status === "failed") && now - dropMs > KEEP_FINISHED_MS) {
      await r.hdel(SNIPES_HASH, s.id);
      removed++;
    } else if ((s.status === "running" || s.status === "waiting") && now - dropMs > STUCK_RUNNING_MS) {
      await r.hset(SNIPES_HASH, {
        [s.id]: {
          ...s,
          status: "failed",
          result: s.status === "running" ? "Run did not finish (server restarted?) — check Resy for a booking." : "Never fired — the scheduler did not call back.",
        },
      });
    }
  }
  return removed;
}

/** Test helper. */
export function _resetSnipeStoreState(): void {
  legacyDropped = false;
}
