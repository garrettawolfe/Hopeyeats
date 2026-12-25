/**
 * The user's day / time-window / blackout preferences, applied the same way in
 * the browser (what to show and notify about) and on the server (what may be
 * auto-booked).
 */

import { weekdayName } from "@/lib/nyTime";
import { timeInWindow, type TimeWindow } from "@/lib/slotSelection";

export interface TimeFilters {
  preferredDays?: string[];
  dayTimeWindows?: Record<string, TimeWindow | undefined>;
  blackoutDates?: Array<{ date: string }>;
}

/** Window used for a preferred day that has no explicit window yet (matches the Settings UI). */
export const DEFAULT_DAY_WINDOW: Required<TimeWindow> = { start: "18:00", end: "21:30" };

export function windowForDay(day: string, filters: TimeFilters): TimeWindow {
  const w = filters.dayTimeWindows?.[day];
  return w && (w.start || w.end) ? w : DEFAULT_DAY_WINDOW;
}

function isBlackedOut(date: string, filters: TimeFilters): boolean {
  return Boolean(filters.blackoutDates?.some((b) => b.date === date));
}

/**
 * Display / notification filter. With no preferred days, every day passes.
 */
export function slotMatchesFilters(slot: { date: string; time: string }, filters: TimeFilters): boolean {
  if (isBlackedOut(slot.date, filters)) return false;
  const days = filters.preferredDays ?? [];
  if (days.length === 0) return true;
  const day = weekdayName(slot.date);
  if (!days.includes(day)) return false;
  return timeInWindow(slot.time, windowForDay(day, filters));
}

/**
 * Auto-book filter: stricter. Unattended booking needs an explicit preferred
 * day and a bounded time window, otherwise it is refused — "no preferences"
 * must never mean "book anything".
 */
export function slotEligibleForAutoBook(slot: { date: string; time: string }, filters: TimeFilters | undefined): boolean {
  if (!filters) return false;
  const days = filters.preferredDays ?? [];
  if (days.length === 0) return false;
  if (isBlackedOut(slot.date, filters)) return false;
  const day = weekdayName(slot.date);
  if (!days.includes(day)) return false;
  const w = windowForDay(day, filters);
  if (!w.start || !w.end) return false;
  return timeInWindow(slot.time, w);
}

/** Dates (from a list) that fall on a preferred day and are not blacked out. */
export function filterDatesByPreference(dates: string[], filters: TimeFilters | undefined): string[] {
  if (!filters) return dates;
  const days = filters.preferredDays ?? [];
  return dates.filter((d) => !isBlackedOut(d, filters) && (days.length === 0 || days.includes(weekdayName(d))));
}
