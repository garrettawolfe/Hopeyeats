/**
 * Proves that the scheduler can reach this server, the same way it will for a
 * real drop: a delayed, signed call to the same address. It touches no Resy
 * account and books nothing.
 */

import { requireRedis } from "@/lib/redis";

export const TIMER_TEST_DELAY_SECONDS = 20;
const TTL_SECONDS = 15 * 60;
const keyFor = (id: string) => `wolfepack:timer-test:${id}`;

export interface TimerTest {
  owner: string;
  /** when the call was asked for (ms) */
  dueAt: number;
  receivedAt?: number;
}

export async function saveTimerTest(id: string, test: TimerTest): Promise<void> {
  await requireRedis().set(keyFor(id), test, { ex: TTL_SECONDS });
}

export async function getTimerTest(id: string): Promise<TimerTest | null> {
  return requireRedis().get<TimerTest>(keyFor(id));
}

/** Called when the scheduler's signed call arrives. Only the first arrival counts. */
export async function recordTimerTest(id: string, now: number = Date.now()): Promise<boolean> {
  const test = await getTimerTest(id);
  if (!test || test.receivedAt) return false;
  await saveTimerTest(id, { ...test, receivedAt: now });
  return true;
}
