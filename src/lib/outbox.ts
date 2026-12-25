/**
 * Messages that must reach the phone (a table was booked, a booking is unclear).
 * If ntfy does not take one, it is kept in Redis and tried again every round.
 */

import { sendNtfyMessage } from "@/lib/notifications";
import { getRedis } from "@/lib/redis";

export type PhoneMessage = Parameters<typeof sendNtfyMessage>[1];

const keyFor = (owner: string) => `wolfepack:watch:outbox:${owner}`;

export async function sendImportant(owner: string, topic: string, message: PhoneMessage): Promise<void> {
  if (await sendNtfyMessage({ topic }, message)) return;
  try {
    await getRedis()?.hset(keyFor(owner), { [`${Date.now()}`]: message });
  } catch (err) {
    console.error(`[Watch] LOST message "${message.title}":`, err instanceof Error ? err.message : err);
  }
}

export async function flushOutbox(owner: string, topic: string): Promise<void> {
  const r = getRedis();
  const waiting = (await r?.hgetall<Record<string, PhoneMessage>>(keyFor(owner))) ?? {};
  for (const [id, message] of Object.entries(waiting).sort(([a], [b]) => Number(a) - Number(b))) {
    if (!(await sendNtfyMessage({ topic }, message))) return;
    await r!.hdel(keyFor(owner), id);
  }
}
