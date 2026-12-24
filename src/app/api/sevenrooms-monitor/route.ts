import { NextResponse } from "next/server";
import { fetchSevenRoomsAvailability } from "@/lib/sevenRoomsMonitor";

export async function POST(req: Request) {
  const start = Date.now();
  console.log("[sevenrooms-monitor] START");

  try {
    const body = await req.json();
    const { venues, date, partySize = 2 } = body as {
      venues: Array<{ id: string; name: string; sevenRoomsVenueId: string }>;
      date: string;
      partySize?: number;
    };

    if (!venues?.length || !date) {
      return NextResponse.json(
        { error: "Missing venues or date" },
        { status: 400 },
      );
    }

    const results: Array<{
      venueName: string;
      venueId: string;
      slots: Array<{ time: string; date: string }>;
    }> = [];

    for (const venue of venues) {
      if (!venue.sevenRoomsVenueId) continue;
      const slots = await fetchSevenRoomsAvailability(
        venue.sevenRoomsVenueId,
        date,
        partySize,
      );
      results.push({
        venueName: venue.name,
        venueId: venue.sevenRoomsVenueId,
        slots,
      });
    }

    const ms = Date.now() - start;
    console.log(
      `[sevenrooms-monitor] DONE in ${ms}ms — checked ${venues.length} venues`,
    );

    return NextResponse.json({ results, ms });
  } catch (err) {
    console.error("[sevenrooms-monitor] ERROR", err);
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}
