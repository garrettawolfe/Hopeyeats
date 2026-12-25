/**
 * Browser cookies a signed-in user pasted/synced from resy.com or
 * opentable.com. Stored per user (never shared between profiles) for 24 hours.
 *
 * Note: a script on those sites can only read document.cookie, which omits
 * HttpOnly cookies — so what lands here is a partial session at best.
 */

import { getRedis } from "@/lib/redis";

export type CookieSite = "resy" | "opentable";

export interface SyncedCookies {
  raw: string;
  count: number;
  syncedAt: string;
}

export interface CookieSyncStatus {
  synced: boolean;
  syncedAt?: string;
  cookieCount?: number;
}

const TTL_SECONDS = 24 * 60 * 60;
const MAX_COOKIE_BYTES = 16 * 1024;

function key(site: CookieSite, owner: string): string {
  return `wolfepack:cookies:${site}:${owner}`;
}

/**
 * Normalise a document.cookie string: keep well-formed name=value pairs only,
 * drop anything that could inject a header. Returns null if nothing usable.
 */
export function sanitizeCookieString(input: unknown): { raw: string; count: number } | null {
  if (typeof input !== "string" || input.length === 0 || input.length > MAX_COOKIE_BYTES) return null;
  const pairs: string[] = [];
  for (const part of input.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!/^[\w!#$%&'*+.^`|~-]+$/.test(name)) continue;
    if (/[\r\n;,\s]/.test(value) || /[^\x21-\x7e]/.test(value)) continue;
    pairs.push(`${name}=${value}`);
  }
  if (pairs.length === 0) return null;
  return { raw: pairs.join("; "), count: pairs.length };
}

export async function saveSyncedCookies(site: CookieSite, owner: string, raw: string, count: number): Promise<boolean> {
  const r = getRedis();
  if (!r) return false;
  const payload: SyncedCookies = { raw, count, syncedAt: new Date().toISOString() };
  await r.set(key(site, owner), payload, { ex: TTL_SECONDS });
  return true;
}

export async function loadSyncedCookies(site: CookieSite, owner: string): Promise<SyncedCookies | null> {
  const r = getRedis();
  if (!r) return null;
  try {
    return (await r.get<SyncedCookies>(key(site, owner))) ?? null;
  } catch {
    return null;
  }
}

export async function clearSyncedCookies(site: CookieSite, owner: string): Promise<void> {
  const r = getRedis();
  if (!r) return;
  await r.del(key(site, owner));
}

export async function syncedCookieStatus(site: CookieSite, owner: string): Promise<CookieSyncStatus> {
  const data = await loadSyncedCookies(site, owner);
  if (!data) return { synced: false };
  return { synced: true, syncedAt: data.syncedAt, cookieCount: data.count };
}
