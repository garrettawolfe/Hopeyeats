import { restaurants } from "@/data/restaurants";
import { loadOTCookies } from "@/lib/scheduledSnipes";

export const maxDuration = 60;

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

// Module-level cache so RIDs persist between cold-start-free requests
const ridCache = new Map<string, number>();

function delay(ms: number) {
  return new Promise<void>((r) => setTimeout(r, ms));
}

/** Discover numeric OpenTable RID from a slug by parsing the restaurant page. */
async function discoverRid(slug: string, cookieHeader?: string): Promise<number | null> {
  if (ridCache.has(slug)) return ridCache.get(slug)!;
  try {
    const headers: Record<string, string> = { "User-Agent": UA, Accept: "text/html" };
    if (cookieHeader) headers["Cookie"] = cookieHeader;
    const res = await fetch(`https://www.opentable.com/${slug}`, {
      headers,
      redirect: "follow",
    });
    if (!res.ok) return null;
    const html = await res.text();
    // Try __NEXT_DATA__ restaurantId first
    const nextDataMatch = html.match(/"restaurantId"\s*:\s*(\d+)/);
    if (nextDataMatch) {
      const rid = parseInt(nextDataMatch[1], 10);
      ridCache.set(slug, rid);
      return rid;
    }
    // Fallback: "rid":12345 pattern
    const ridMatch = html.match(/"rid"\s*:\s*(\d+)/);
    if (ridMatch) {
      const rid = parseInt(ridMatch[1], 10);
      ridCache.set(slug, rid);
      return rid;
    }
    return null;
  } catch {
    return null;
  }
}

/** Fetch availability for one RID, one date. Returns list of time strings. */
async function fetchOTAvailability(
  rid: number,
  date: string,
  partySize: number,
  cookieHeader?: string,
): Promise<string[]> {
  const url =
    `https://www.opentable.com/restref/api/availability` +
    `?rid=${rid}&partySize=${partySize}` +
    `&startTime=${date}T12:00:00&endTime=${date}T22:00:00` +
    `&attribution=${rid}&lang=en-US`;
  try {
    const headers: Record<string, string> = {
      "User-Agent": UA,
      Accept: "application/json",
      Referer: "https://www.opentable.com/",
      "X-Requested-With": "XMLHttpRequest",
    };
    if (cookieHeader) headers["Cookie"] = cookieHeader;

    const res = await fetch(url, { headers });
    if (!res.ok) return [];
    const data = await res.json();
    // Response: { availability: [{ datetime: "2026-01-15T19:00:00", ...}, ...] }
    const slots: string[] = [];
    const avail = data?.availability ?? data?.slots ?? [];
    for (const slot of avail) {
      const dt: string =
        slot.datetime ?? slot.time ?? slot.startTime ?? "";
      if (dt) {
        // Extract HH:MM from ISO or time-only string
        const timePart = dt.includes("T") ? dt.split("T")[1].slice(0, 5) : dt.slice(0, 5);
        slots.push(timePart);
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

  // Load OT browser cookies (synced from user's opentable.com session)
  const otCookieData = await loadOTCookies();
  const cookieHeader = otCookieData?.raw || undefined;

  const otRestaurants = restaurants.filter(
    (r) =>
      r.reservationMethod === "opentable" &&
      r.openTableSlug !== null &&
      (!restaurantIds || restaurantIds.includes(r.id)),
  );

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (obj: unknown) =>
        controller.enqueue(encoder.encode(JSON.stringify(obj) + "\n"));

      let totalFound = 0;

      for (let i = 0; i < otRestaurants.length; i++) {
        const r = otRestaurants[i];
        send({ type: "progress", restaurant: r.name, index: i, total: otRestaurants.length });

        const slug = r.openTableSlug!;
        // Use hardcoded RID if available, otherwise try to discover it
        const rid = r.openTableRid ?? await discoverRid(slug);

        if (!rid) {
          send({ type: "result", restaurantId: r.id, restaurantName: r.name, platform: "opentable", slots: [] });
          await delay(300);
          continue;
        }

        // Check daysAhead dates
        const today = new Date();
        const slots: Array<{ date: string; time: string; partySize: number }> = [];

        for (let d = 1; d <= daysAhead; d++) {
          const dt = new Date(today);
          dt.setDate(today.getDate() + d);
          const dateStr = dt.toISOString().slice(0, 10);
          const times = await fetchOTAvailability(rid, dateStr, partySize, cookieHeader);
          for (const t of times) {
            slots.push({ date: dateStr, time: t, partySize });
          }
          await delay(150);
        }

        totalFound += slots.length;
        send({ type: "result", restaurantId: r.id, restaurantName: r.name, platform: "opentable", openTableRid: rid, openTableSlug: slug, slots });
        await delay(500);
      }

      send({ type: "done", totalFound });
      controller.close();
    },
  });

  return new Response(stream, {
    headers: { "Content-Type": "application/x-ndjson" },
  });
}
