/**
 * Validation of a "schedule a snipe" request. Pure, so it is easy to test.
 */

import { restaurants, type Restaurant } from "@/data/restaurants";
import { nyDateString, parseTime24 } from "@/lib/nyTime";

export interface SnipeRequest {
  restaurantIds: string[];
  dates: string[];
  preferredTimes: string[];
  timeRadius: number;
  snipeWindowSeconds: number;
  partySize: number;
  dropTime: string;
}

export const SNIPE_LIMITS = {
  maxRestaurants: 4,
  maxDates: 6,
  maxTimes: 16,
  minWindowSeconds: 10,
  maxWindowSeconds: 120,
  maxRadiusMinutes: 180,
  maxPartySize: 10,
} as const;

export type Validated<T> = { ok: true; value: T } | { ok: false; error: string };

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isRealDate(d: string): boolean {
  if (!DATE_RE.test(d)) return false;
  const [y, m, day] = d.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, day));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === day;
}

function normaliseTime(t: unknown): string | null {
  const p = parseTime24(t);
  return p ? `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}` : null;
}

function intInRange(value: unknown, fallback: number, min: number, max: number): number | null {
  const n = value === undefined || value === null ? fallback : Number(value);
  if (!Number.isInteger(n) || n < min || n > max) return null;
  return n;
}

export function snipeTargetsFor(ids: string[]): Restaurant[] {
  return restaurants.filter(
    (r) => ids.includes(r.id) && r.resyVenueId !== null && r.resyUrl !== null,
  );
}

export function validateSnipeRequest(body: unknown, now: Date = new Date()): Validated<SnipeRequest> {
  if (!body || typeof body !== "object") return { ok: false, error: "Invalid request body" };
  const b = body as Record<string, unknown>;

  const restaurantIds = Array.isArray(b.restaurantIds) ? [...new Set(b.restaurantIds.filter((x): x is string => typeof x === "string"))] : [];
  if (restaurantIds.length === 0) return { ok: false, error: "Select at least one restaurant" };
  if (restaurantIds.length > SNIPE_LIMITS.maxRestaurants) return { ok: false, error: `Select at most ${SNIPE_LIMITS.maxRestaurants} restaurants per snipe` };
  const targets = snipeTargetsFor(restaurantIds);
  if (targets.length !== restaurantIds.length) {
    const known = new Set(targets.map((t) => t.id));
    return { ok: false, error: `Not a Resy restaurant with a known venue id: ${restaurantIds.filter((id) => !known.has(id)).join(", ")}` };
  }

  const dates = Array.isArray(b.dates) ? [...new Set(b.dates.filter((x): x is string => typeof x === "string"))].sort() : [];
  if (dates.length === 0) return { ok: false, error: "Select at least one dining date" };
  if (dates.length > SNIPE_LIMITS.maxDates) return { ok: false, error: `Select at most ${SNIPE_LIMITS.maxDates} dates per snipe` };
  const today = nyDateString(now);
  for (const d of dates) {
    if (!isRealDate(d)) return { ok: false, error: `Invalid date: ${d}` };
    if (d < today) return { ok: false, error: `Date ${d} is in the past` };
  }

  const rawTimes = Array.isArray(b.preferredTimes) ? b.preferredTimes : [];
  const preferredTimes: string[] = [];
  for (const t of rawTimes) {
    const n = normaliseTime(t);
    if (!n) return { ok: false, error: `Invalid time: ${String(t)}` };
    if (!preferredTimes.includes(n)) preferredTimes.push(n);
  }
  if (preferredTimes.length === 0) return { ok: false, error: "Select at least one dining time" };
  if (preferredTimes.length > SNIPE_LIMITS.maxTimes) return { ok: false, error: "Too many dining times" };

  const dropTime = normaliseTime(b.dropTime);
  if (!dropTime) return { ok: false, error: "Drop time must be HH:MM (New York time)" };

  const timeRadius = intInRange(b.timeRadius, 30, 0, SNIPE_LIMITS.maxRadiusMinutes);
  if (timeRadius === null) return { ok: false, error: "Time flexibility must be 0–180 minutes" };
  const snipeWindowSeconds = intInRange(b.snipeWindowSeconds, 60, SNIPE_LIMITS.minWindowSeconds, SNIPE_LIMITS.maxWindowSeconds);
  if (snipeWindowSeconds === null) return { ok: false, error: "Snipe window must be 10–120 seconds" };
  const partySize = intInRange(b.partySize, 2, 1, SNIPE_LIMITS.maxPartySize);
  if (partySize === null) return { ok: false, error: "Party size must be 1–10" };

  return { ok: true, value: { restaurantIds, dates, preferredTimes, timeRadius, snipeWindowSeconds, partySize, dropTime } };
}
