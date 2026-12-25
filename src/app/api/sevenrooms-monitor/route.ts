import { restaurants } from "@/data/restaurants";
import { requireSession } from "@/lib/auth";
import {
  BROWSER_UA,
  SEVENROOMS_MAX_DAYS_PER_REQUEST,
  classifyHttpFailure,
  parseSevenRoomsAvailability,
  sevenRoomsRangeUrl,
  summariseDateOutcomes,
  type ExternalCheck,
  type ExternalSlot,
} from "@/lib/externalMonitor";
import { addDays, nyDateString } from "@/lib/nyTime";

export const maxDuration = 60;

const MAX_DAYS = 14;
const REQUEST_TIMEOUT_MS = 8000;

type RangeOutcome = { ok: true; slots: ExternalSlot[] } | { ok: false; reason: "blocked" | "error" | "unknown_venue" };

async function fetchRange(venueSlug: string, startDate: string, numDays: number, partySize: number): Promise<RangeOutcome> {
  try {
    const res = await fetch(sevenRoomsRangeUrl(venueSlug, startDate, numDays, partySize), {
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

async function checkVenue(venueSlug: string, daysAhead: number, partySize: number): Promise<ExternalCheck> {
  const today = nyDateString();
  const outcomes: Array<{ ok: true; slots: ExternalSlot[] } | { ok: false; reason: "blocked" | "error" }> = [];
  for (let offset = 0; offset < daysAhead; offset += SEVENROOMS_MAX_DAYS_PER_REQUEST) {
    const numDays = Math.min(SEVENROOMS_MAX_DAYS_PER_REQUEST, daysAhead - offset);
    const outcome = await fetchRange(venueSlug, addDays(today, offset), numDays, partySize);
    if (!outcome.ok && outcome.reason === "unknown_venue") {
      return { status: "unknown_venue", slots: [], message: "SevenRooms does not recognise this venue id." };
    }
    outcomes.push(outcome as (typeof outcomes)[number]);
    // Stop at the first refusal rather than pushing on.
    if (!outcome.ok && outcome.reason === "blocked") break;
    await new Promise((r) => setTimeout(r, 200));
  }
  return summariseDateOutcomes(outcomes);
}

/**
 * POST /api/sevenrooms-monitor
 * Body: { restaurantIds?, partySize?, daysAhead? }
 * Streams NDJSON `result` events, each with an explicit `status`.
 */
export async function POST(request: Request) {
  const session = requireSession(request);
  if (!session.ok) return session.response;

  const body = (await request.json().catch(() => ({}))) as { restaurantIds?: string[]; partySize?: number; daysAhead?: number };
  const partySize = Number.isInteger(body.partySize) && body.partySize! >= 1 && body.partySize! <= 12 ? body.partySize! : 2;
  const daysAhead = Number.isInteger(body.daysAhead) ? Math.min(Math.max(body.daysAhead!, 1), MAX_DAYS) : MAX_DAYS;

  const targets = restaurants.filter(
    (r) => r.reservationMethod === "sevenrooms" && (!body.restaurantIds || body.restaurantIds.includes(r.id)),
  );

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (obj: unknown) => {
        try {
          controller.enqueue(encoder.encode(JSON.stringify(obj) + "\n"));
        } catch {
          /* client went away */
        }
      };
      let totalFound = 0;
      for (const r of targets) {
        const check: ExternalCheck = r.sevenRoomsVenueId
          ? await checkVenue(r.sevenRoomsVenueId, daysAhead, partySize)
          : { status: "unknown_venue", slots: [], message: "No verified SevenRooms venue id for this restaurant." };
        totalFound += check.slots.length;
        send({
          type: "result",
          restaurantId: r.id,
          restaurantName: r.name,
          platform: "sevenrooms",
          status: check.status,
          ...(check.message ? { message: check.message } : {}),
          slots: check.slots,
          checkedAt: new Date().toISOString(),
        });
      }
      send({ type: "done", totalFound });
      try {
        controller.close();
      } catch {
        /* already closed */
      }
    },
  });

  return new Response(stream, { headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" } });
}
