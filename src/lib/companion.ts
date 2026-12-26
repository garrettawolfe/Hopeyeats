/**
 * The Chrome companion: checks OpenTable and DoorDash from the owner's own
 * signed-in browser, because both refuse this server. The extension opens one
 * ordinary page at a time, reads the times shown on it and reports them here;
 * this module decides which page comes next and which tables are news.
 *
 * It does not get around bot checks: when a site shows one, that site rests.
 */

import { createHash, randomBytes } from "node:crypto";
import { restaurants } from "@/data/restaurants";
import { doorDashReservationUrl, ON_DOORDASH, openTableRestaurantUrl } from "@/lib/externalMonitor";
import { addDays, minutesOfDay, nextDropInstant, nyDateString, nyForwardDates, nyHour, parseBookingTimeTo24, weekdayName } from "@/lib/nyTime";
import { getRedis, requireRedis } from "@/lib/redis";
import { filterDatesByPreference, slotMatchesFilters, windowForDay } from "@/lib/slotFilters";
import type { WatchConfig } from "@/lib/watchStore";

export type CompanionPlatform = "opentable" | "doordash";
type Restaurant = (typeof restaurants)[number];

export interface Visit {
  platform: CompanionPlatform;
  restaurantId: string;
  name: string;
  url: string;
  date: string;
  time: string;
  partySize: number;
  /** open the page at this moment (ms); absent = now */
  at?: number;
}

/** What one date at one restaurant looked like last time. */
export interface Seen {
  /** last attempt, whatever came of it (ms) */
  tried: number;
  /** last time the page could be read (ms) */
  at?: number;
  /** every time shown then */
  times: string[];
  problem?: ReportStatus;
}

export type ReportStatus = "ok" | "blocked" | "unreadable" | "wrong_page";
const STATUSES = new Set<ReportStatus>(["ok", "blocked", "unreadable", "wrong_page"]);

const DATES_PER_RESTAURANT = 8;
/** A release is handed out this long before it happens, so the page can open on the second. */
const DROP_LEAD_MS = 75_000;
const DROP_WINDOW_MS = 3 * 60_000;
const BLOCK_PAUSE_MS = 60 * 60_000;

// ─── Pairing ─────────────────────────────────────────────────────────────────

const KEYS = "wolfepack:companion:keys";
const ownKey = (owner: string) => `wolfepack:companion:key:${owner}`;
const stateKey = (owner: string) => `wolfepack:companion:state:${owner}`;
const seenKey = (owner: string) => `wolfepack:companion:seen:${owner}`;
const layoutKey = (owner: string) => `wolfepack:companion:layout:${owner}`;
const digest = (key: string) => createHash("sha256").update(key).digest("hex");

/** Create the extension's key (shown once; only its hash is kept). Replaces any earlier one. */
export async function pairCompanion(owner: string): Promise<string> {
  await unpairCompanion(owner);
  const key = `wpc_${randomBytes(24).toString("hex")}`;
  await requireRedis().hset(KEYS, { [digest(key)]: owner });
  await requireRedis().set(ownKey(owner), digest(key));
  return key;
}

export async function unpairCompanion(owner: string): Promise<void> {
  const old = await requireRedis().get<string>(ownKey(owner));
  if (old) await requireRedis().hdel(KEYS, old);
  await requireRedis().del(ownKey(owner), stateKey(owner), seenKey(owner), layoutKey(owner));
}

export async function companionOwner(request: Request): Promise<string | null> {
  const key = request.headers.get("authorization")?.match(/^Bearer (wpc_[0-9a-f]{48})$/)?.[1];
  return key ? ((await getRedis()?.hget<string>(KEYS, digest(key))) ?? null) : null;
}

export interface CompanionState {
  lastSeenAt?: number;
  pausedUntil?: Partial<Record<CompanionPlatform, number>>;
}
export const isPaired = async (owner: string) => Boolean(await getRedis()?.get<string>(ownKey(owner)));
export const loadState = async (owner: string) => (await getRedis()?.get<CompanionState>(stateKey(owner))) ?? {};
export const saveState = async (owner: string, state: CompanionState) => void (await requireRedis().set(stateKey(owner), state));
export const loadSeen = async (owner: string) => (await getRedis()?.hgetall<Record<string, Seen>>(seenKey(owner))) ?? {};
export async function saveSeen(owner: string, field: string, seen: Seen): Promise<void> {
  await requireRedis().hset(seenKey(owner), { [field]: seen });
}
/** Drop dates that have passed. */
export async function pruneSeen(owner: string, all: Record<string, Seen>, today: string): Promise<void> {
  const old = Object.keys(all).filter((f) => f.split("|")[2] < today);
  if (old.length > 0) await requireRedis().hdel(seenKey(owner), ...old);
}

// ─── Page layouts, for teaching the extension a page it cannot read ──────────

export async function saveLayout(owner: string, name: string, layout: unknown): Promise<boolean> {
  if (!/^[a-z]+:[a-z]+$/.test(name) || JSON.stringify(layout ?? null).length > 60_000) return false;
  await requireRedis().hset(layoutKey(owner), { [name]: { at: Date.now(), layout } });
  return true;
}
export const loadLayouts = async (owner: string) => (await getRedis()?.hgetall<Record<string, unknown>>(layoutKey(owner))) ?? {};

// ─── What to look at ─────────────────────────────────────────────────────────

export function companionPlatform(r: Restaurant): CompanionPlatform | null {
  if (r.reservationMethod === "opentable" && r.openTableSlug) return "opentable";
  if (r.sevenRoomsVenueId && ON_DOORDASH.has(r.sevenRoomsVenueId)) return "doordash";
  return null;
}

export const fieldFor = (platform: CompanionPlatform, id: string, date: string, partySize: number) => `${platform}|${id}|${date}|${partySize}`;

/** The middle of the day's window, to the half hour: the page shows times around it. */
function aimAt(date: string, config: WatchConfig): string {
  const w = windowForDay(weekdayName(date), config.filters);
  const from = minutesOfDay(w.start ?? "18:00");
  const to = minutesOfDay(w.end ?? "21:30");
  const mid = Math.floor((from + to) / 2 / 30) * 30;
  return `${String(Math.floor(mid / 60)).padStart(2, "0")}:${mid % 60 ? "30" : "00"}`;
}

export function pageUrl(r: Restaurant, platform: CompanionPlatform, date: string, time: string, partySize: number): string {
  return platform === "opentable" ? openTableRestaurantUrl(r.openTableSlug!, date, time, partySize) : doorDashReservationUrl(r.sevenRoomsVenueId!);
}

/** The release happening now or in the next moments, if this restaurant's time is known. */
export function currentDrop(r: Restaurant, now: number): { at: number; date: string } | null {
  const time = parseBookingTimeTo24(r.bookingTime);
  if (!time) return null;
  const at = nextDropInstant(time, new Date(now - DROP_WINDOW_MS)).getTime();
  return at - now <= DROP_LEAD_MS ? { at, date: addDays(nyDateString(new Date(at)), r.advanceDays) } : null;
}

/** The one page to open next, or null when there is nothing to look at right now. */
export function nextVisit(config: WatchConfig, seen: Record<string, Seen>, state: CompanionState, now: number = Date.now()): Visit | null {
  const make = (r: Restaurant, platform: CompanionPlatform, date: string): Visit => {
    const time = aimAt(date, config);
    return { platform, restaurantId: r.id, name: r.name, date, time, partySize: config.partySize, url: pageUrl(r, platform, date, time, config.partySize) };
  };
  const targets = restaurants
    .filter((r) => config.restaurantIds.includes(r.id))
    .map((r) => ({ r, platform: companionPlatform(r) }))
    .filter((t): t is { r: Restaurant; platform: CompanionPlatform } => t.platform !== null && now >= (state.pausedUntil?.[t.platform] ?? 0));

  const drops = targets
    .map((t) => ({ ...t, drop: currentDrop(t.r, now) }))
    .filter((t) => t.drop && filterDatesByPreference([t.drop.date], config.filters).length > 0)
    .map((t) => ({ ...t, drop: t.drop!, last: seen[fieldFor(t.platform, t.r.id, t.drop!.date, config.partySize)] }))
    // Until tables show up: look again and again for the few minutes that matter.
    .filter((t) => !(t.last && (t.last.at ?? 0) >= t.drop.at && t.last.times.length > 0))
    .sort((a, b) => (a.last?.tried ?? 0) - (b.last?.tried ?? 0) || a.drop.at - b.drop.at);
  if (drops.length > 0) return { ...make(drops[0].r, drops[0].platform, drops[0].drop.date), at: drops[0].drop.at };

  const hour = nyHour(new Date(now));
  if (hour >= 2 && hour < 7) return null;
  const today = nyDateString(new Date(now));
  let best: { visit: Visit; tried: number } | null = null;
  for (const { r, platform } of targets) {
    const dates = filterDatesByPreference(nyForwardDates(r.advanceDays + 1, new Date(now)), config.filters).filter((d) => d >= today).slice(0, DATES_PER_RESTAURANT);
    for (const date of dates) {
      const tried = seen[fieldFor(platform, r.id, date, config.partySize)]?.tried ?? 0;
      if (!best || tried < best.tried) best = { visit: make(r, platform, date), tried };
    }
  }
  return best?.visit ?? null;
}

/** When the extension must ask again, so that it is ready for the next release. */
export function nextDropWake(config: WatchConfig, now: number = Date.now()): number | null {
  let wake: number | null = null;
  for (const r of restaurants) {
    const time = parseBookingTimeTo24(r.bookingTime);
    if (!time || !config.restaurantIds.includes(r.id) || !companionPlatform(r)) continue;
    // Skip a release whose hand-out moment is already here: that one is in the current answer.
    const at = nextDropInstant(time, new Date(now + DROP_LEAD_MS)).getTime();
    if (filterDatesByPreference([addDays(nyDateString(new Date(at)), r.advanceDays)], config.filters).length === 0) continue;
    if (wake === null || at - DROP_LEAD_MS < wake) wake = at - DROP_LEAD_MS;
  }
  return wake;
}

// ─── What was seen ───────────────────────────────────────────────────────────

export interface Report {
  platform: CompanionPlatform;
  restaurant: Restaurant;
  date: string;
  partySize: number;
  status: ReportStatus;
  times: string[];
}

export function parseReport(body: unknown): Report | null {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const restaurant = restaurants.find((r) => r.id === b.restaurantId);
  const platform = restaurant ? companionPlatform(restaurant) : null;
  if (!restaurant || !platform || platform !== b.platform) return null;
  if (typeof b.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(b.date)) return null;
  if (!STATUSES.has(b.status as ReportStatus)) return null;
  const partySize = Number(b.partySize);
  if (!Number.isInteger(partySize) || partySize < 1 || partySize > 10) return null;
  const times = Array.isArray(b.times) ? [...new Set(b.times)].filter((t): t is string => typeof t === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(t)).sort().slice(0, 100) : [];
  return { platform, restaurant, date: b.date, partySize, status: b.status as ReportStatus, times };
}

/** Which of the reported times deserve an alert, and what to remember. */
export function digestReport(report: Report, before: Seen | undefined, config: WatchConfig, now: number): { fresh: string[]; seen: Seen } {
  if (report.status !== "ok") return { fresh: [], seen: { times: [], ...before, tried: now, problem: report.status } };
  const seen: Seen = { tried: now, at: now, times: report.times };
  if (report.partySize !== config.partySize) return { fresh: [], seen };
  const drop = currentDrop(report.restaurant, now);
  // On a date that has just been released every table is new, even at the first look.
  const released = drop !== null && drop.date === report.date && now >= drop.at && (before?.at ?? 0) < drop.at;
  if (!before?.at && !released) return { fresh: [], seen };
  const known = new Set(before?.times ?? []);
  return { fresh: report.times.filter((time) => !known.has(time) && slotMatchesFilters({ date: report.date, time }, config.filters)), seen };
}

export function pauseFor(state: CompanionState, platform: CompanionPlatform, now: number): CompanionState {
  return { ...state, pausedUntil: { ...state.pausedUntil, [platform]: now + BLOCK_PAUSE_MS } };
}
