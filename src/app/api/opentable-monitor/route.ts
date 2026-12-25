import { restaurants } from "@/data/restaurants";
import { requireSession } from "@/lib/auth";
import {
  BROWSER_UA,
  classifyHttpFailure,
  openTableAvailabilityUrl,
  parseOpenTableAvailability,
  summariseDateOutcomes,
  type ExternalCheck,
  type ExternalSlot,
} from "@/lib/externalMonitor";
import { nyForwardDates } from "@/lib/nyTime";
import { filterDatesByPreference, type TimeFilters } from "@/lib/slotFilters";
import { loadSyncedCookies } from "@/lib/syncedCookies";

export const maxDuration = 60;

const MAX_DATES_PER_RESTAURANT = 4;
const REQUEST_TIMEOUT_MS = 8000;
const TIME_BUDGET_MS = 40_000;

/** After OpenTable refuses us, do not ask again for a while (per server process). */
const BLOCK_COOLDOWN_MS = 10 * 60 * 1000;
let blockedUntil = 0;

type DateOutcome = { ok: true; slots: ExternalSlot[] } | { ok: false; reason: "blocked" | "error" };

async function fetchDate(rid: number, date: string, partySize: number, cookieHeader?: string): Promise<DateOutcome> {
  try {
    const headers: Record<string, string> = {
      "User-Agent": BROWSER_UA,
      Accept: "application/json",
      Referer: "https://www.opentable.com/",
    };
    if (cookieHeader) headers.Cookie = cookieHeader;
    const res = await fetch(openTableAvailabilityUrl(rid, date, partySize), {
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) return { ok: false, reason: classifyHttpFailure(res.status) };
    const type = res.headers.get("content-type") ?? "";
    // A 200 HTML page here is a bot-check interstitial, not availability.
    if (!type.includes("json")) return { ok: false, reason: "blocked" };
    const slots = parseOpenTableAvailability(await res.json().catch(() => null), date, partySize);
    return slots ? { ok: true, slots } : { ok: false, reason: "error" };
  } catch {
    return { ok: false, reason: "error" };
  }
}

const BLOCKED_MESSAGE =
  "OpenTable refused the server's requests (bot protection). Use the OpenTable link, or set an availability alert in the OpenTable app.";

/**
 * POST /api/opentable-monitor
 * Body: { restaurantIds?, partySize?, timeFilters? }
 *
 * Best-effort. Checks at most 4 preferred dates per restaurant, stops at the
 * first refusal, and reports every restaurant with an explicit `status`.
 */
export async function POST(request: Request) {
  const session = requireSession(request);
  if (!session.ok) return session.response;

  const body = (await request.json().catch(() => ({}))) as {
    restaurantIds?: string[];
    partySize?: number;
    timeFilters?: TimeFilters;
  };
  const partySize = Number.isInteger(body.partySize) && body.partySize! >= 1 && body.partySize! <= 12 ? body.partySize! : 2;

  const targets = restaurants.filter(
    (r) => r.reservationMethod === "opentable" && (!body.restaurantIds || body.restaurantIds.includes(r.id)),
  );
  const cookieHeader = (await loadSyncedCookies("opentable", session.userKey))?.raw;
  const dates = filterDatesByPreference(nyForwardDates(14, new Date(), 1), body.timeFilters).slice(0, MAX_DATES_PER_RESTAURANT);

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
      const started = Date.now();
      let totalFound = 0;
      let blocked = Date.now() < blockedUntil;

      for (const r of targets) {
        let check: ExternalCheck;
        if (!r.openTableRid) {
          check = { status: "unknown_venue", slots: [], message: "No verified OpenTable restaurant id — availability cannot be checked. Use the OpenTable link." };
        } else if (blocked) {
          check = { status: "blocked", slots: [], message: BLOCKED_MESSAGE };
        } else if (Date.now() - started > TIME_BUDGET_MS) {
          check = { status: "error", slots: [], message: "Not checked this round (time budget used up)." };
        } else {
          const outcomes: DateOutcome[] = [];
          for (const date of dates) {
            const outcome = await fetchDate(r.openTableRid, date, partySize, cookieHeader);
            outcomes.push(outcome);
            if (!outcome.ok && outcome.reason === "blocked") {
              blocked = true;
              blockedUntil = Date.now() + BLOCK_COOLDOWN_MS;
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 250));
          }
          check = summariseDateOutcomes(outcomes);
          if (check.status === "blocked") check.message = BLOCKED_MESSAGE;
        }
        totalFound += check.slots.length;
        send({
          type: "result",
          restaurantId: r.id,
          restaurantName: r.name,
          platform: "opentable",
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
