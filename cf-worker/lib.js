/**
 * Pure helpers for the Resy drop-time Worker. No I/O here, so every rule that
 * decides WHETHER and WHAT to book is unit-tested (src/__tests__/worker.test.ts).
 */

const TZ = "America/New_York";
const DAY_NAMES = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

const pad = (n) => String(n).padStart(2, "0");

/** Wall-clock fields of an instant in New York. */
export function nyParts(instant = new Date()) {
  const out = {};
  for (const p of new Intl.DateTimeFormat("en-US", {
    timeZone: TZ, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).formatToParts(instant)) {
    if (p.type !== "literal") out[p.type] = parseInt(p.value, 10);
  }
  return { year: out.year, month: out.month, day: out.day, hour: out.hour === 24 ? 0 : out.hour, minute: out.minute };
}

/** Calendar arithmetic on YYYY-MM-DD (never "now + n*24h", which breaks across DST). */
export function addDays(dateStr, days) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

export function nyDate(instant = new Date(), offsetDays = 0) {
  const p = nyParts(instant);
  return addDays(`${p.year}-${pad(p.month)}-${pad(p.day)}`, offsetDays);
}

export function nyMinutes(instant = new Date()) {
  const p = nyParts(instant);
  return p.hour * 60 + p.minute;
}

export function weekdayName(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return DAY_NAMES[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}

/** "HH:MM" → minutes since midnight, or null if malformed. */
export function parseHHMM(value) {
  if (typeof value !== "string") return null;
  const m = value.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = parseInt(m[1], 10);
  const min = parseInt(m[2], 10);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

/** How many minutes after the drop the Worker keeps trying. */
export const DROP_WINDOW_MINUTES = 2;

/** True when `nowMinutes` is within [drop, drop + window], wrapping past midnight. */
export function inDropWindow(nowMinutes, dropMinutes, windowMinutes = DROP_WINDOW_MINUTES) {
  const diff = (nowMinutes - dropMinutes + 1440) % 1440;
  return diff >= 0 && diff <= windowMinutes;
}

/**
 * The New York date of the drop this tick belongs to. For a drop just before
 * midnight whose window runs past it, that is yesterday.
 */
export function dropDate(instant, dropMinutes) {
  const now = nyMinutes(instant);
  return now < dropMinutes ? nyDate(instant, -1) : nyDate(instant);
}

/**
 * Check one restaurant's config. Returns { ok: true, restaurant } with
 * normalised fields, or { ok: false, reason }. Nothing is defaulted: a missing
 * drop time or advance window means "we do not know when this drops", and the
 * Worker must not guess 10:00 / 28 days.
 */
export function validateRestaurant(r) {
  if (!r || typeof r !== "object") return { ok: false, reason: "not an object" };
  if (!Number.isInteger(r.resyVenueId) || r.resyVenueId <= 0) return { ok: false, reason: "missing Resy venue id" };
  if (!Number.isInteger(r.advanceDays) || r.advanceDays < 1 || r.advanceDays > 120) return { ok: false, reason: "unknown advance window" };
  const dropMinutes = parseHHMM(r.dropTime);
  if (dropMinutes === null) return { ok: false, reason: "unknown drop time" };
  const partySize = Number.isInteger(r.partySize) && r.partySize >= 1 && r.partySize <= 12 ? r.partySize : null;
  if (partySize === null) return { ok: false, reason: "invalid party size" };
  return {
    ok: true,
    restaurant: {
      id: String(r.id ?? r.resyVenueId),
      name: String(r.name ?? r.resyVenueId).slice(0, 80),
      resyVenueId: r.resyVenueId,
      advanceDays: r.advanceDays,
      dropTime: r.dropTime,
      dropMinutes,
      partySize,
      enabled: r.enabled !== false,
    },
  };
}

/**
 * The time window the user will accept on `date`, or null when that date must
 * not be booked at all (not a preferred day, blacked out, or no bounded window).
 */
export function windowForDate(date, prefs) {
  if (!prefs) return null;
  if (Array.isArray(prefs.blackoutDates) && prefs.blackoutDates.includes(date)) return null;
  const days = Array.isArray(prefs.preferredDays) ? prefs.preferredDays : [];
  const day = weekdayName(date);
  if (days.length === 0 || !days.includes(day)) return null;
  const w = prefs.dayTimeWindows && prefs.dayTimeWindows[day];
  if (!w) return null;
  const start = parseHHMM(w.start);
  const end = parseHHMM(w.end);
  if (start === null || end === null || end < start) return null;
  return { start, end };
}

/**
 * Choose which slots to try, best first: only slots inside the window, ordered
 * by distance from the middle of it. Returns [] when nothing fits — the caller
 * must then book nothing.
 */
export function rankSlotsInWindow(slots, window) {
  if (!window) return [];
  const mid = (window.start + window.end) / 2;
  return slots
    .map((s) => ({ s, min: parseHHMM(s.time) }))
    .filter((x) => x.min !== null && x.min >= window.start && x.min <= window.end)
    .sort((a, b) => Math.abs(a.min - mid) - Math.abs(b.min - mid) || a.min - b.min)
    .map((x) => x.s);
}

/** [date, time] in New York. A timestamp with a zone is converted; one without is already local. */
function localWhen(when) {
  if (/[ T]\d{2}:\d{2}.*(Z|[+-]\d{2}:?\d{2})$/i.test(when)) {
    const instant = new Date(when.replace(" ", "T"));
    if (!Number.isNaN(instant.getTime())) {
      const p = nyParts(instant);
      return [nyDate(instant), `${pad(p.hour)}:${pad(p.minute)}`];
    }
  }
  const m = when.match(/^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}))?/);
  return m ? [m[1], m[2] || ""] : ["", ""];
}

/**
 * Normalise Resy's /3/user/reservations payload to [{ venueId, date, time }].
 * Returns null for any shape it does not recognise: an unreadable answer must
 * never be mistaken for "no reservations". Mirrors src/lib/resyBooking.ts.
 */
export function parseReservations(data) {
  const items = Array.isArray(data) ? data : data && data.reservations;
  if (!Array.isArray(items)) return null;
  const out = [];
  for (const item of items) {
    if (!item || typeof item !== "object") return null;
    const [whenDate, whenTime] = localWhen(typeof item.when === "string" ? item.when : "");
    const date = typeof item.day === "string" && item.day ? item.day.slice(0, 10) : whenDate;
    const time = typeof item.time_slot === "string" && item.time_slot ? item.time_slot.slice(0, 5) : whenTime;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    const venueId = (item.venue && item.venue.id && (item.venue.id.resy ?? item.venue.id)) ?? item.venue_id ?? 0;
    out.push({ venueId: Number(venueId) || 0, date, time });
  }
  return out;
}

const mealPeriod = (minutes) => (minutes < 11 * 60 ? "breakfast" : minutes < 16 * 60 ? "lunch" : "dinner");

/**
 * Why a booking at venue/date/time must not happen given what the account
 * already holds (and what this Worker run has already taken). null = fine.
 */
export function bookingConflict(reservations, venueId, date, time) {
  const proposed = parseHHMM(time);
  for (const r of reservations) {
    if (r.date !== date) continue;
    if (r.venueId === venueId) return "already booked at this restaurant on this date";
    const existing = parseHHMM(r.time);
    // A reservation whose time is unknown might be this meal: treat it as a conflict.
    if (proposed !== null && (existing === null || mealPeriod(proposed) === mealPeriod(existing))) {
      return `already have a ${mealPeriod(proposed)} reservation on this date`;
    }
  }
  return null;
}

/** Constant-time string comparison. */
export function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i % (x.length || 1)] ?? 0) ^ (y[i % (y.length || 1)] ?? 0);
  return diff === 0;
}

/**
 * Split a per-invocation subrequest budget across the restaurants dropping
 * now. Returns polls per restaurant and the pause between polls.
 */
export function planPolling(restaurantCount, budget, durationMs, reservedPerRestaurant = 3, sharedOverhead = 2) {
  const n = Math.max(1, restaurantCount);
  const available = Math.max(0, budget - sharedOverhead - n * reservedPerRestaurant);
  const pollsEach = Math.floor(available / n);
  if (pollsEach < 1) return { pollsEach: 0, intervalMs: durationMs };
  return { pollsEach, intervalMs: Math.max(700, Math.floor(durationMs / pollsEach)) };
}
