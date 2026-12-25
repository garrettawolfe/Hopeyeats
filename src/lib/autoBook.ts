/**
 * Book one table for one restaurant, unattended. Shared by the open page's
 * auto-book and the background watcher, so both follow the same rules:
 *
 *  - never book without knowing what the account already holds;
 *  - never book a second table at a restaurant, or a second meal in one slot;
 *  - take the account+date lock before the booking request and settle it after;
 *  - stop at an unclear answer instead of trying another table.
 */

import type { BookingLock } from "@/lib/bookingLock";
import { nyDateString } from "@/lib/nyTime";
import type { AvailabilitySlot } from "@/lib/resyApi";
import { bookReservation, getSlotDetails, hasTimeConflict, invalidateReservationCache, lookupExistingReservations } from "@/lib/resyBooking";

export type AutoBookOutcome =
  | { kind: "nothing" }
  /** the account's reservations could not be read, so nothing was tried */
  | { kind: "reservations_unknown"; slot: AvailabilitySlot }
  | { kind: "already_holding"; date: string; time: string }
  | { kind: "booked"; slot: AvailabilitySlot; reservationId?: string }
  /** a booking request went out and got no clear answer: it may have gone through */
  | { kind: "uncertain"; slot: AvailabilitySlot; error: string }
  /** refusedByResy is false when only our own date lock stood in the way */
  | { kind: "failed"; slot: AvailabilitySlot; error: string; refusedByResy: boolean }
  | { kind: "stopped" };

export interface AutoBookRequest {
  authToken: string;
  paymentMethodId: number;
  lock: BookingLock;
  venueId: number;
  /** tables that already passed the user's day and time rules */
  candidates: AvailabilitySlot[];
  /** ids of tables that have only just appeared: tried first */
  newIds: Set<string>;
  partySize: number;
  /** asked right before each booking request goes out */
  shouldStop?: () => boolean | Promise<boolean>;
}

const MAX_TRIES = 3;

export async function tryAutoBook(req: AutoBookRequest): Promise<AutoBookOutcome> {
  if (req.candidates.length === 0) return { kind: "nothing" };

  // Always Resy's current answer, never a cached one: the user may have booked elsewhere.
  const lookup = await lookupExistingReservations(req.authToken, { fresh: true });
  if (!lookup.known) return { kind: "reservations_unknown", slot: req.candidates[0] };

  const today = nyDateString();
  const already = lookup.reservations.find((r) => r.venueId === req.venueId && r.date >= today);
  if (already) return { kind: "already_holding", date: already.date, time: already.time };

  const open = req.candidates.filter((slot) => !hasTimeConflict(lookup.reservations, slot.date, slot.time));
  if (open.length === 0) return { kind: "nothing" };
  // New openings first, then earliest.
  open.sort((a, b) => Number(req.newIds.has(b.id)) - Number(req.newIds.has(a.id)) || a.date.localeCompare(b.date) || a.time.localeCompare(b.time));

  let lastError = "no slot could be held";
  let attempted = open[0];
  let refusedByResy = false;
  for (const slot of open.slice(0, MAX_TRIES)) {
    attempted = slot;
    const details = await getSlotDetails(req.authToken, slot.configToken, slot.date, req.partySize);
    if ("error" in details) {
      lastError = details.error;
      refusedByResy = true;
      continue;
    }
    const claim = await req.lock.acquire(slot.date);
    if (!claim.ok) {
      lastError = claim.state === "uncertain"
        ? `an earlier booking request for ${slot.date} never got a clear answer — check Resy; auto-book will not book that date again today`
        : `another booking for ${slot.date} on this Resy account is in progress or was just made`;
      continue;
    }
    // The very last thing before the request: "off" must mean off.
    if (await req.shouldStop?.()) {
      await req.lock.settle(slot.date, "rejected");
      return { kind: "stopped" };
    }
    const result = await bookReservation(req.authToken, details.bookToken, req.paymentMethodId);
    await req.lock.settle(slot.date, result.success ? "booked" : result.uncertain ? "uncertain" : "rejected");
    invalidateReservationCache(req.authToken);
    if (result.success) return { kind: "booked", slot, reservationId: result.reservationId };
    lastError = result.error ?? "booking failed";
    refusedByResy = true;
    // Never try another slot while the outcome of this one is unknown.
    if (result.uncertain) return { kind: "uncertain", slot, error: lastError };
  }
  return { kind: "failed", slot: attempted, error: lastError, refusedByResy };
}
