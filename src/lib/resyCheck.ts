/** One polite availability check of one Resy restaurant. Shared by the live page and the background watcher. */

import { addDays, nyDateString } from "@/lib/nyTime";
import { checkVenueAvailability, fetchVenueCalendar, getForwardDates, type VenueCheck } from "@/lib/resyApi";
import type { MonitoredRestaurant } from "@/lib/resyMonitor";
import { filterDatesByPreference, type TimeFilters } from "@/lib/slotFilters";

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const MAX_FIND_DATES_PER_VENUE = 4;
export const MAX_WINDOW_DAYS = 45;

/**
 * Check one restaurant: ask the calendar which days in the booking window have
 * inventory, then fetch slots for the first few of those days. If the calendar
 * cannot be read, fall back to looking at the nearest preferred days directly.
 */
export interface RestaurantCheck extends VenueCheck {
  windowEnd?: string | null;
  /** dates for which `slots` is the full current answer */
  authoritativeDates: string[];
  /** dates the calendar reports as available that were not opened this poll */
  moreAvailableDates: string[];
  /** dates that were opened but could not be read */
  unreadDates?: string[];
}

export async function checkRestaurant(
  restaurant: MonitoredRestaurant,
  partySize: number,
  authToken: string | undefined,
  filters: TimeFilters | undefined,
  maxDates: number,
  /** lower = opened first; ties go to the earliest date */
  priorityOf: (date: string) => number = () => 0,
): Promise<RestaurantCheck> {
  const today = nyDateString();
  // Always ask for the widest range: Resy only returns days that are actually open for booking,
  // so this does not depend on the advance-window number in the data file being right.
  const windowDays = MAX_WINDOW_DAYS;
  const windowEndDate = addDays(today, windowDays);
  let calendar = await fetchVenueCalendar(restaurant.resyVenueId, today, windowEndDate, partySize, authToken);
  if (!calendar.ok && calendar.reason === "error") {
    // Resy's calendar endpoint fails intermittently with a 500; one retry usually succeeds.
    await delay(350);
    calendar = await fetchVenueCalendar(restaurant.resyVenueId, today, windowEndDate, partySize, authToken);
  }

  if (!calendar.ok) {
    if (calendar.reason === "venue_not_found" || calendar.reason === "rate_limited" || calendar.reason === "blocked") {
      return { slots: [], status: "failed", failure: calendar.reason, datesChecked: 0, datesFailed: 0, okDates: [], authoritativeDates: [], moreAvailableDates: [] };
    }
    // Calendar had a persistent error: look at the nearest preferred days directly.
    const fallbackDates = filterDatesByPreference(getForwardDates(Math.min(windowDays + 1, 14)), filters).slice(0, maxDates);
    const direct = await checkVenueAvailability(
      restaurant.resyVenueId, restaurant.name, restaurant.resyUrl, fallbackDates, partySize, authToken, maxDates,
    );
    // The window was not fully covered, so a clean result is still only partial.
    return {
      ...direct,
      status: direct.status === "ok" ? "partial" : direct.status,
      failure: direct.failure ?? "error",
      authoritativeDates: direct.okDates,
      moreAvailableDates: [],
    };
  }

  const wanted = filterDatesByPreference(calendar.availableDates, filters)
    .sort((a, b) => priorityOf(a) - priorityOf(b) || a.localeCompare(b));
  const toFetch = wanted.slice(0, maxDates);
  const notFetched = wanted.slice(maxDates);
  // Days the calendar covers that are not "available" have no tables: that is a full answer for them.
  const availableSet = new Set(calendar.availableDates);
  const soldOutDates = calendar.scheduledDates.filter((d) => !availableSet.has(d));

  if (toFetch.length === 0) {
    // Whole window read in one call; nothing bookable on the days the user wants.
    return {
      slots: [], status: "ok", datesChecked: calendar.scheduledDates.length, datesFailed: 0, okDates: [],
      windowEnd: calendar.lastCalendarDay, authoritativeDates: calendar.scheduledDates, moreAvailableDates: [],
    };
  }
  const detail = await checkVenueAvailability(
    restaurant.resyVenueId, restaurant.name, restaurant.resyUrl, toFetch, partySize, authToken, maxDates,
  );
  return {
    ...detail,
    // Dates beyond the per-poll limit are reported separately (moreAvailableDates), not as a failure.
    datesChecked: calendar.scheduledDates.length,
    windowEnd: calendar.lastCalendarDay,
    authoritativeDates: [...soldOutDates, ...detail.okDates],
    moreAvailableDates: notFetched,
    unreadDates: toFetch.filter((d) => !detail.okDates.includes(d)),
  };
}
