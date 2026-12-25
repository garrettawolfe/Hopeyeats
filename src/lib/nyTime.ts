/**
 * New York time helpers.
 *
 * Every restaurant here is on Eastern time, and reservation "drops" are defined
 * in Eastern wall-clock time. The server runs in UTC, so anything that says
 * "today", "9:00 AM" or "quiet hours" must go through these helpers rather than
 * Date#toISOString() or fixed UTC offsets (which are wrong for half the year).
 *
 * Pure functions with no Node-only dependencies: safe to import in the browser
 * and in the Cloudflare Worker tests.
 */

export const NY_TZ = "America/New_York";

export interface ZonedParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number; // 0-23
  minute: number;
  second: number;
}

const partsFormatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = partsFormatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    partsFormatters.set(timeZone, f);
  }
  return f;
}

/** Wall-clock fields of an instant in a time zone. */
export function zonedParts(instant: Date = new Date(), timeZone: string = NY_TZ): ZonedParts {
  const out: Record<string, number> = {};
  for (const p of formatterFor(timeZone).formatToParts(instant)) {
    if (p.type !== "literal") out[p.type] = parseInt(p.value, 10);
  }
  return {
    year: out.year,
    month: out.month,
    day: out.day,
    hour: out.hour === 24 ? 0 : out.hour,
    minute: out.minute,
    second: out.second,
  };
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** Calendar-date arithmetic on a YYYY-MM-DD string (time-zone independent). */
export function addDays(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

/** Day of week (0 = Sunday) of a YYYY-MM-DD calendar date. */
export function weekdayOf(dateStr: string): number {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

export const WEEKDAY_NAMES = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;

export function weekdayName(dateStr: string): (typeof WEEKDAY_NAMES)[number] {
  return WEEKDAY_NAMES[weekdayOf(dateStr)];
}

/** Today's date (plus an offset in days) in New York, as YYYY-MM-DD. */
export function nyDateString(instant: Date = new Date(), offsetDays = 0): string {
  const p = zonedParts(instant, NY_TZ);
  return addDays(`${p.year}-${pad(p.month)}-${pad(p.day)}`, offsetDays);
}

/** Current hour (0-23) in New York. */
export function nyHour(instant: Date = new Date()): number {
  return zonedParts(instant, NY_TZ).hour;
}

/** "HH:MM" wall-clock time in New York. */
export function nyTimeString(instant: Date = new Date()): string {
  const p = zonedParts(instant, NY_TZ);
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

/** The next `count` New York calendar dates starting today. */
export function nyForwardDates(count: number, instant: Date = new Date(), startOffset = 0): string[] {
  const today = nyDateString(instant);
  return Array.from({ length: Math.max(0, count) }, (_, i) => addDays(today, i + startOffset));
}

function offsetMs(instantMs: number, timeZone: string): number {
  const p = zonedParts(new Date(instantMs), timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(instantMs / 1000) * 1000;
}

/**
 * Convert a wall-clock date + time in a zone to the UTC instant, correctly
 * across DST. A time skipped by spring-forward resolves to the instant after
 * the gap; a time repeated by fall-back resolves to its first occurrence.
 */
export function zonedTimeToUtc(dateStr: string, time: string, timeZone: string = NY_TZ): Date {
  const [y, m, d] = dateStr.split("-").map(Number);
  const [hh, mm] = time.split(":").map(Number);
  const wall = Date.UTC(y, m - 1, d, hh, mm, 0);
  const first = wall - offsetMs(wall, timeZone);
  const second = wall - offsetMs(first, timeZone);
  if (second === first) return new Date(first);
  // Near a transition the two guesses differ; keep the one that round-trips,
  // preferring the earlier instant.
  const candidates = [first, second].sort((a, b) => a - b);
  for (const c of candidates) {
    const p = zonedParts(new Date(c), timeZone);
    if (p.hour === hh && p.minute === mm && p.day === d) return new Date(c);
  }
  return new Date(Math.max(first, second));
}

/** Parse "HH:MM" (24h). Returns null if malformed. */
export function parseTime24(time: unknown): { hour: number; minute: number } | null {
  if (typeof time !== "string") return null;
  const m = time.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const hour = parseInt(m[1], 10);
  const minute = parseInt(m[2], 10);
  if (hour > 23 || minute > 59) return null;
  return { hour, minute };
}

/** Parse the data file's "9:00 AM ET" format to "09:00". Returns null if unknown. */
export function parseBookingTimeTo24(bookingTime: string | null | undefined): string | null {
  if (!bookingTime) return null;
  const m = bookingTime.match(/^\s*(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  if (!m) return null;
  let h = parseInt(m[1], 10);
  const min = parseInt(m[2], 10);
  if (h < 1 || h > 12 || min > 59) return null;
  const pm = m[3].toUpperCase() === "PM";
  if (pm && h !== 12) h += 12;
  if (!pm && h === 12) h = 0;
  return `${pad(h)}:${pad(min)}`;
}

/**
 * The next instant at which the New York wall clock reads `dropTime`.
 * If that time has already passed today (or is right now), it is tomorrow's.
 */
export function nextDropInstant(dropTime: string, now: Date = new Date()): Date {
  if (!parseTime24(dropTime)) throw new Error(`Invalid drop time "${dropTime}" (expected HH:MM)`);
  const today = nyDateString(now);
  const todayDrop = zonedTimeToUtc(today, dropTime);
  if (todayDrop.getTime() > now.getTime()) return todayDrop;
  return zonedTimeToUtc(addDays(today, 1), dropTime);
}

/**
 * The dining date that opens at the next drop: the New York date of the drop
 * plus the restaurant's advance window.
 */
export function diningDateForNextDrop(advanceDays: number, dropTime: string, now: Date = new Date()): string {
  return addDays(nyDateString(nextDropInstant(dropTime, now)), advanceDays);
}

/** Minutes since midnight for "HH:MM", or NaN. */
export function minutesOfDay(time: string): number {
  const t = parseTime24(time);
  return t ? t.hour * 60 + t.minute : NaN;
}
