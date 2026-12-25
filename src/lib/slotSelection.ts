/**
 * Slot selection: decide which available slots are acceptable and in what order
 * to try booking them. Shared by the live snipe, the scheduled snipe and the
 * monitor's auto-book, so they cannot disagree about what "a good slot" is.
 *
 * Rules:
 * - A slot is acceptable only if it is within `radiusMinutes` of at least one
 *   preferred time. Nothing outside that is ever returned.
 * - With no preferred times nothing is acceptable. Booking "whatever is first"
 *   is how a 10:45 PM table gets charged to a card; callers must ask for times.
 * - Acceptable slots are ordered by distance to the nearest preferred time;
 *   ties go to the earlier-listed preferred time, then the earlier slot.
 */

import { minutesOfDay } from "@/lib/nyTime";

export interface TimedSlot {
  time: string; // "HH:MM"
}

export interface SlotScore {
  /** minutes from the nearest preferred time */
  distance: number;
  /** index of that preferred time in the caller's list */
  preferredIndex: number;
}

export function scoreSlotTime(
  slotTime: string,
  preferredTimes: readonly string[],
  radiusMinutes: number,
): SlotScore | null {
  const slotMin = minutesOfDay(slotTime);
  if (Number.isNaN(slotMin)) return null;
  let best: SlotScore | null = null;
  preferredTimes.forEach((pref, index) => {
    const prefMin = minutesOfDay(pref);
    if (Number.isNaN(prefMin)) return;
    const distance = Math.abs(slotMin - prefMin);
    if (distance > radiusMinutes) return;
    if (!best || distance < best.distance) best = { distance, preferredIndex: index };
  });
  return best;
}

/** Acceptable slots, best first. Never returns a slot outside the radius. */
export function rankSlots<T extends TimedSlot>(
  slots: readonly T[],
  preferredTimes: readonly string[],
  radiusMinutes: number,
): T[] {
  const scored: Array<{ slot: T; score: SlotScore }> = [];
  for (const slot of slots) {
    const score = scoreSlotTime(slot.time, preferredTimes, radiusMinutes);
    if (score) scored.push({ slot, score });
  }
  scored.sort(
    (a, b) =>
      a.score.distance - b.score.distance ||
      a.score.preferredIndex - b.score.preferredIndex ||
      a.slot.time.localeCompare(b.slot.time),
  );
  return scored.map((s) => s.slot);
}

export interface TimeWindow {
  start?: string;
  end?: string;
}

/** True if "HH:MM" falls inside an inclusive window (missing bounds are open). */
export function timeInWindow(time: string, window: TimeWindow | undefined): boolean {
  if (!window) return true;
  if (window.start && time < window.start) return false;
  if (window.end && time > window.end) return false;
  return true;
}
