/**
 * What the app sends to the Cloudflare Worker for a user's selection.
 * Venue id, advance window and drop time come from the server's data file —
 * never from the browser — and a restaurant without a known fixed drop time is
 * refused rather than given a default.
 */

import { restaurants } from "@/data/restaurants";
import { parseBookingTimeTo24 } from "@/lib/nyTime";

export interface WorkerRestaurant {
  id: string;
  name: string;
  resyVenueId: number;
  advanceDays: number;
  dropTime: string;
  partySize: number;
  enabled: true;
}

export interface WorkerRejection {
  id: string;
  name: string;
  reason: string;
}

export function buildWorkerRestaurants(
  selection: Array<{ id: string; partySize?: number }>,
): { accepted: WorkerRestaurant[]; rejected: WorkerRejection[] } {
  const accepted: WorkerRestaurant[] = [];
  const rejected: WorkerRejection[] = [];
  for (const sel of selection) {
    const r = restaurants.find((x) => x.id === sel.id);
    if (!r) {
      rejected.push({ id: String(sel.id), name: String(sel.id), reason: "unknown restaurant" });
      continue;
    }
    const dropTime = parseBookingTimeTo24(r.bookingTime);
    if (!r.resyVenueId) {
      rejected.push({ id: r.id, name: r.name, reason: "no Resy venue id" });
    } else if (!dropTime) {
      rejected.push({ id: r.id, name: r.name, reason: "no fixed drop time known (rolling release, or the time is unverified)" });
    } else {
      const partySize = Number.isInteger(sel.partySize) && sel.partySize! >= 1 && sel.partySize! <= 10 ? sel.partySize! : 2;
      accepted.push({ id: r.id, name: r.name, resyVenueId: r.resyVenueId, advanceDays: r.advanceDays, dropTime, partySize, enabled: true });
    }
  }
  return { accepted, rejected };
}
