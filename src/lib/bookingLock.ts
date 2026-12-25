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
const RELEASE_IF_OWNER = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

const memory = new Map<string, { value: string; expiresAt: number }>();

export interface BookingLock {
  /** Take the date. On refusal, says what is holding it. */
  acquire: (date: string, opts?: { override?: boolean }) => Promise<{ ok: true } | { ok: false; state: LockState }>;
  /** Report how the booking request ended. "rejected" frees the date. */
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

export function bookingLock(accountKey: string): BookingLock {
  const owner = randomUUID();
  const keyFor = (date: string) => `wolfepack:book-lock:${accountKey}:${date}`;
  const held = `held:${owner}`;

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

  return {
    async acquire(date, { override = false } = {}) {
      const key = keyFor(date);
      try {
        if (await write(key, held, HELD_SECONDS, true)) return { ok: true };
        const state = String((await read(key)) ?? "held").split(":")[0];
        const known: LockState = state === "booked" || state === "uncertain" ? state : "held";
        // Only a person who has been asked may book over a finished attempt, and nobody over one in flight.
        if (override && known !== "held" && (await write(key, held, HELD_SECONDS))) return { ok: true };
        return { ok: false, state: known };
      } catch (err) {
        console.error("[BookingLock] storage error:", err instanceof Error ? err.message : err);
        return { ok: false, state: "held" };
      }
    },
    async settle(date, outcome) {
      const key = keyFor(date);
      try {
        if (outcome === "rejected") {
          const r = getRedis();
          if (r) await r.eval(RELEASE_IF_OWNER, [key], [held]);
          else if (readMemory(key) === held) memory.delete(key);
        } else {
          await write(key, `${outcome}:${owner}`, outcome === "booked" ? BOOKED_SECONDS : UNCERTAIN_SECONDS);
        }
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
