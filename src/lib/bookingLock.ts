/**
 * One lock per Resy ACCOUNT and dining date, taken before every /3/book call
 * the app makes: scheduled snipes, auto-book and tap-to-book all share it.
 *
 * States: held (a request is in flight), booked (kept briefly, because Resy's
 * reservation list can lag), uncertain (a request got no clear answer; kept for
 * a day so nothing unattended books that evening again).
 *
 * Without Redis there is a single process and no scheduled snipes, so an
 * in-memory map is enough. With Redis, any storage error means "not acquired".
 */

import { createHash, randomUUID } from "node:crypto";
import { getRedis } from "@/lib/redis";

export type LockState = "held" | "booked" | "uncertain";

const HELD_SECONDS = 180;
const BOOKED_SECONDS = 180;
const UNCERTAIN_SECONDS = 24 * 60 * 60;
const SECONDS: Record<LockState, number> = { held: HELD_SECONDS, booked: BOOKED_SECONDS, uncertain: UNCERTAIN_SECONDS };
/** KEYS[1]; ARGV: expected value, [new value, ttl seconds]. Without a new value the key is deleted. */
const COMPARE_AND_SWAP =
  "if redis.call('get', KEYS[1]) ~= ARGV[1] then return 0 end " +
  "if ARGV[2] then redis.call('set', KEYS[1], ARGV[2], 'EX', ARGV[3]) else redis.call('del', KEYS[1]) end return 1";

const memory = new Map<string, { value: string; expiresAt: number }>();

export interface BookingLock {
  /** Take the date. On refusal, says what is holding it. */
  acquire: (date: string, opts?: { override?: boolean }) => Promise<{ ok: true } | { ok: false; state: LockState }>;
  /** Report how the booking request ended. "rejected" puts back whatever was there before. */
  settle: (date: string, outcome: "booked" | "uncertain" | "rejected") => Promise<void>;
}

/** Stable across logins and devices, unlike a hash of the token. */
export function accountKeyFor(accountId: string): string {
  return createHash("sha256").update(accountId).digest("hex").slice(0, 32);
}

function readMemory(key: string): string | null {
  const entry = memory.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    memory.delete(key);
    return null;
  }
  return entry.value;
}

function stateOf(value: string): LockState {
  const state = value.split(":")[0];
  return state === "booked" || state === "uncertain" ? state : "held";
}

export function bookingLock(accountKey: string): BookingLock {
  const owner = randomUUID();
  const keyFor = (date: string) => `wolfepack:book-lock:${accountKey}:${date}`;
  const held = `held:${owner}`;
  /** What an override replaced, so a refusal does not erase an unresolved earlier attempt. */
  const replaced = new Map<string, string>();

  const read = async (key: string): Promise<string | null> => {
    const r = getRedis();
    return r ? r.get<string>(key) : readMemory(key);
  };
  const write = async (key: string, value: string, ex: number, nx = false): Promise<boolean> => {
    const r = getRedis();
    if (r) {
      const result = await r.set(key, value, nx ? { ex, nx } : { ex });
      return result === "OK" || result === true;
    }
    if (nx && readMemory(key) !== null) return false;
    memory.set(key, { value, expiresAt: Date.now() + ex * 1000 });
    return true;
  };

  const swap = async (key: string, expected: string, next?: string): Promise<boolean> => {
    const ttl = next ? SECONDS[stateOf(next)] : 0;
    const r = getRedis();
    if (r) return Number(await r.eval(COMPARE_AND_SWAP, [key], next ? [expected, next, String(ttl)] : [expected])) === 1;
    if (readMemory(key) !== expected) return false;
    if (next) memory.set(key, { value: next, expiresAt: Date.now() + ttl * 1000 });
    else memory.delete(key);
    return true;
  };

  return {
    async acquire(date, { override = false } = {}) {
      const key = keyFor(date);
      try {
        if (await write(key, held, HELD_SECONDS, true)) return { ok: true };
        const current = String((await read(key)) ?? "held");
        const state = stateOf(current);
        // Only a person who has been asked may book over a finished attempt, and nobody over one in flight.
        if (override && state !== "held" && (await swap(key, current, held))) {
          replaced.set(date, current);
          return { ok: true };
        }
        return { ok: false, state };
      } catch (err) {
        console.error("[BookingLock] storage error:", err instanceof Error ? err.message : err);
        return { ok: false, state: "held" };
      }
    },
    async settle(date, outcome) {
      const key = keyFor(date);
      try {
        if (outcome === "rejected") {
          await swap(key, held, replaced.get(date));
        } else {
          await write(key, `${outcome}:${owner}`, SECONDS[outcome]);
        }
        replaced.delete(date);
      } catch (err) {
        // The "held" entry stays until it expires, which errs on the safe side.
        console.error("[BookingLock] could not record outcome:", err instanceof Error ? err.message : err);
      }
    },
  };
}

/** Test helper. */
export function _resetBookingLocks(): void {
  memory.clear();
}
