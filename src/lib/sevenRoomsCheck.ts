/** One availability check of one SevenRooms venue. Shared by the live page and the background watcher. */

import {
  BROWSER_UA,
  SEVENROOMS_DAYS_PER_REQUEST,
  classifyHttpFailure,
  parseSevenRoomsAvailability,
  sevenRoomsRangeUrl,
  summariseDateOutcomes,
  type ExternalCheck,
  type ExternalSlot,
} from "@/lib/externalMonitor";
import { addDays, nyDateString } from "@/lib/nyTime";

const REQUEST_TIMEOUT_MS = 8000;

type RangeOutcome = { ok: true; slots: ExternalSlot[] } | { ok: false; reason: "blocked" | "error" | "unknown_venue" };

async function fetchRange(venueSlug: string, startDate: string, partySize: number): Promise<RangeOutcome> {
  try {
    const res = await fetch(sevenRoomsRangeUrl(venueSlug, startDate, partySize), {
      headers: { "User-Agent": BROWSER_UA, Accept: "application/json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      if (res.status === 400 && /no venue/i.test(text)) return { ok: false, reason: "unknown_venue" };
      return { ok: false, reason: classifyHttpFailure(res.status) };
    }
    const slots = parseSevenRoomsAvailability(await res.json().catch(() => null), partySize);
    return slots ? { ok: true, slots } : { ok: false, reason: "error" };
  } catch {
    return { ok: false, reason: "error" };
  }
}

export async function checkSevenRoomsVenue(venueSlug: string, daysAhead: number, partySize: number): Promise<ExternalCheck> {
  const today = nyDateString();
  const outcomes: Array<{ ok: true; slots: ExternalSlot[] } | { ok: false; reason: "blocked" | "error" }> = [];
  const readDates: string[] = [];
  for (let offset = 0; offset < daysAhead; offset += SEVENROOMS_DAYS_PER_REQUEST) {
    const outcome = await fetchRange(venueSlug, addDays(today, offset), partySize);
    if (!outcome.ok && outcome.reason === "unknown_venue") {
      return { status: "unknown_venue", slots: [], message: "SevenRooms does not recognise this venue id." };
    }
    outcomes.push(outcome as (typeof outcomes)[number]);
    if (outcome.ok) for (let i = 0; i < SEVENROOMS_DAYS_PER_REQUEST; i++) readDates.push(addDays(today, offset + i));
    // Stop at the first refusal rather than pushing on.
    if (!outcome.ok && outcome.reason === "blocked") break;
    await new Promise((r) => setTimeout(r, 200));
  }
  return { ...summariseDateOutcomes(outcomes), readDates };
}
