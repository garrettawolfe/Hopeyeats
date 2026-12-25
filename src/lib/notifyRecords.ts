/**
 * Log of Resy "Notify Me" requests placed through the app, per user.
 * One hash per user, one field per record: no read-modify-write of a list.
 */

import { getRedis, requireRedis } from "@/lib/redis";

export interface NotifyRecord {
  id: string;
  restaurantId: string;
  restaurantName: string;
  venueId: number;
  date: string;
  time?: string;
  partySize: number;
  placedAt: string;
  status: "placed" | "failed";
  error?: string;
}

function key(owner: string): string {
  return `wolfepack:notifies:v2:${owner}`;
}

/** Stable id: placing the same request twice overwrites instead of duplicating. */
export function notifyRecordId(restaurantId: string, date: string, time: string | undefined, partySize: number): string {
  return `${restaurantId}|${date}|${time ?? "any"}|${partySize}`;
}

export async function listNotifyRecords(owner: string): Promise<NotifyRecord[]> {
  const r = getRedis();
  if (!r) return [];
  const all = (await r.hgetall<Record<string, NotifyRecord>>(key(owner))) ?? {};
  return Object.values(all)
    .filter((rec): rec is NotifyRecord => Boolean(rec && rec.id))
    .sort((a, b) => b.placedAt.localeCompare(a.placedAt));
}

export async function saveNotifyRecords(owner: string, records: NotifyRecord[]): Promise<void> {
  if (records.length === 0) return;
  const fields: Record<string, NotifyRecord> = {};
  for (const rec of records) fields[rec.id] = rec;
  await requireRedis().hset(key(owner), fields);
}

export async function removeNotifyRecord(owner: string, id: string): Promise<void> {
  const r = getRedis();
  if (!r) return;
  await r.hdel(key(owner), id);
}
