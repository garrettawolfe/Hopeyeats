import { restaurants } from "@/data/restaurants";
import { requireSession } from "@/lib/auth";
import type { ExternalCheck } from "@/lib/externalMonitor";
import { checkSevenRoomsVenue } from "@/lib/sevenRoomsCheck";

export const maxDuration = 60;

const MAX_DAYS = 14;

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
          ? await checkSevenRoomsVenue(r.sevenRoomsVenueId, daysAhead, partySize)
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
