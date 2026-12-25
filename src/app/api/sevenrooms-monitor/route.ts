import { restaurants } from "@/data/restaurants";

export const maxDuration = 60;

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

function delay(ms: number) {
  return new Promise<void>((r) => setTimeout(r, ms));
}

/** Fetch SevenRooms availability for a venue starting from start_date for num_days. */
async function fetchSRAvailability(
  venueId: string,
  startDate: string,
  numDays: number,
  partySize: number,
): Promise<Array<{ date: string; time: string; partySize: number }>> {
  const url =
    `https://www.sevenrooms.com/api-yoa/availability/range/get` +
    `?venue=${venueId}&time_slot=19:00:00&party_size=${partySize}` +
    `&start_date=${startDate}&num_days=${numDays}` +
    `&channel=SEVENROOMS_SEARCH&selected_language_code=en`;
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": UA,
        Accept: "application/json",
        Referer: "https://www.sevenrooms.com/",
        "x-origin": "https://www.sevenrooms.com",
      },
    });
    if (!res.ok) return [];
    const data = await res.json();
    const availability: Array<{ date: string; timeslots?: Array<{ time: string }> }> =
      data?.data?.availability ?? [];

    const slots: Array<{ date: string; time: string; partySize: number }> = [];
    for (const day of availability) {
      if (!day.timeslots?.length) continue;
      for (const ts of day.timeslots) {
        // time is like "7:00 PM" or "19:00"
        let time = ts.time ?? "";
        // Normalize to HH:MM 24-hour
        if (time.includes("AM") || time.includes("PM")) {
          const [timePart, ampm] = time.split(" ");
          const [hStr, mStr] = timePart.split(":");
          let h = parseInt(hStr, 10);
          if (ampm === "PM" && h !== 12) h += 12;
          if (ampm === "AM" && h === 12) h = 0;
          time = `${String(h).padStart(2, "0")}:${mStr}`;
        }
        slots.push({ date: day.date, time: time.slice(0, 5), partySize });
      }
    }
    return slots;
  } catch {
    return [];
  }
}

export async function POST(request: Request) {
  const body = await request.json().catch(() => ({}));
  const {
    restaurantIds,
    partySize = 2,
    daysAhead = 14,
  } = body as {
    restaurantIds?: string[];
    partySize?: number;
    daysAhead?: number;
  };

  const srRestaurants = restaurants.filter(
    (r) =>
      r.reservationMethod === "sevenrooms" &&
      r.sevenRoomsVenueId !== null &&
      (!restaurantIds || restaurantIds.includes(r.id)),
  );

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (obj: unknown) =>
        controller.enqueue(encoder.encode(JSON.stringify(obj) + "\n"));

      let totalFound = 0;
      const today = new Date().toISOString().slice(0, 10);

      for (let i = 0; i < srRestaurants.length; i++) {
        const r = srRestaurants[i];
        send({ type: "progress", restaurant: r.name, index: i, total: srRestaurants.length });

        const slots = await fetchSRAvailability(
          r.sevenRoomsVenueId!,
          today,
          daysAhead,
          partySize,
        );

        totalFound += slots.length;
        send({ type: "result", restaurantId: r.id, restaurantName: r.name, platform: "sevenrooms", slots });
        await delay(300);
      }

      send({ type: "done", totalFound });
      controller.close();
    },
  });

  return new Response(stream, {
    headers: { "Content-Type": "application/x-ndjson" },
  });
}
