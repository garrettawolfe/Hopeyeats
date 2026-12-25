/** Comparing alert settings between this device and the server (pure). */

import { windowForDay, type TimeFilters } from "@/lib/slotFilters";

export interface WatchSettings {
  topic: string;
  restaurantIds: string[];
  partySize: number;
  filters: TimeFilters;
}

export interface WatchChange {
  topic?: string;
  partySize?: number;
  filters?: Partial<TimeFilters>;
  addRestaurants?: string[];
  removeRestaurants?: string[];
}

/** Only what affects alerts: the windows of days that are switched on, in a fixed order. */
function effective(f: TimeFilters) {
  const days = [...(f.preferredDays ?? [])].sort();
  return {
    days: JSON.stringify(days),
    windows: JSON.stringify(days.map((d) => { const w = windowForDay(d, f); return [d, w.start, w.end]; })),
    blackouts: JSON.stringify((f.blackoutDates ?? []).map((b) => b.date).sort()),
  };
}

/** What changed from `before` to `after`, or null if nothing that matters did. */
export function diffWatchSettings(before: WatchSettings, after: WatchSettings): WatchChange | null {
  const change: WatchChange = {};
  if (before.topic !== after.topic) change.topic = after.topic;
  if (before.partySize !== after.partySize) change.partySize = after.partySize;
  const a = effective(before.filters);
  const b = effective(after.filters);
  const filters: Partial<TimeFilters> = {};
  if (a.days !== b.days) filters.preferredDays = after.filters.preferredDays;
  if (a.windows !== b.windows) filters.dayTimeWindows = after.filters.dayTimeWindows;
  if (a.blackouts !== b.blackouts) filters.blackoutDates = after.filters.blackoutDates;
  if (Object.keys(filters).length > 0) change.filters = filters;
  const added = after.restaurantIds.filter((id) => !before.restaurantIds.includes(id));
  const removed = before.restaurantIds.filter((id) => !after.restaurantIds.includes(id));
  if (added.length > 0) change.addRestaurants = added;
  if (removed.length > 0) change.removeRestaurants = removed;
  return Object.keys(change).length > 0 ? change : null;
}

export function sameWatchSettings(a: WatchSettings, b: WatchSettings): boolean {
  return diffWatchSettings(a, b) === null;
}

/** One change that does what `older` and then `newer` would have done. */
export function mergeWatchChanges(older: WatchChange | null, newer: WatchChange): WatchChange {
  if (!older) return newer;
  const combine = (a: string[] = [], undone: string[] = [], b: string[] = []) => [...new Set([...a.filter((id) => !undone.includes(id)), ...b])];
  const add = combine(older.addRestaurants, newer.removeRestaurants, newer.addRestaurants);
  const remove = combine(older.removeRestaurants, newer.addRestaurants, newer.removeRestaurants);
  return {
    ...older,
    ...newer,
    ...(older.filters || newer.filters ? { filters: { ...older.filters, ...newer.filters } } : {}),
    ...(add.length > 0 ? { addRestaurants: add } : { addRestaurants: undefined }),
    ...(remove.length > 0 ? { removeRestaurants: remove } : { removeRestaurants: undefined }),
  };
}
