import { NextResponse } from "next/server";
import { restaurants } from "@/data/restaurants";
import { requireSession } from "@/lib/auth";
import { addDays, nyDateString } from "@/lib/nyTime";
import { fetchVenueCalendar, hasValidCookies, warmUpImperva, type CalendarResult } from "@/lib/resyApi";

const MAX_IDS = 6;
const CACHE_MS = 3 * 60 * 1000;
const cache = new Map<string, { at: number; value: WindowInfo }>();

type WindowInfo =
  | { ok: true; lastBookableDate: string; nextDateToOpen: string; availableDates: string[] }
  | { ok: false; reason: string };

/**
 * GET /api/resy-window?ids=lilia,carbone&partySize=2
 *
 * What Resy itself currently says about each restaurant's booking window: the
 * last date anyone can book right now, and therefore the next date that will
 * be released. Lets the Snipe screen aim at the right date without trusting
 * the static advance-window numbers in the data file.
 */
export async function GET(request: Request) {
  const session = requireSession(request);
  if (!session.ok) return session.response;

  const url = new URL(request.url);
  const ids = (url.searchParams.get("ids") ?? "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, MAX_IDS);
  const partyParam = Number(url.searchParams.get("partySize"));
  const partySize = Number.isInteger(partyParam) && partyParam >= 1 && partyParam <= 10 ? partyParam : 2;

  const today = nyDateString();
  const windows: Record<string, WindowInfo> = {};

  for (const id of ids) {
    const r = restaurants.find((x) => x.id === id);
    if (!r?.resyVenueId) {
      windows[id] = { ok: false, reason: "not a Resy restaurant with a known venue id" };
      continue;
    }
    const key = `${id}:${partySize}:${today}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) {
      windows[id] = hit.value;
      continue;
    }

    // Without the cookies Resy's own site hands out, it refuses even an ordinary request.
    if (!hasValidCookies()) await warmUpImperva();
    let cal: CalendarResult = await fetchVenueCalendar(r.resyVenueId, today, addDays(today, 60), partySize);
    if (!cal.ok && cal.reason === "error") {
      await new Promise((resolve) => setTimeout(resolve, 400));
      cal = await fetchVenueCalendar(r.resyVenueId, today, addDays(today, 60), partySize);
    }

    let value: WindowInfo;
    if (!cal.ok) {
      value = {
        ok: false,
        reason:
          cal.reason === "blocked" ? "Resy refused the request (bot protection)"
            : cal.reason === "rate_limited" ? "Resy is rate-limiting this server"
              : cal.reason === "venue_not_found" ? "Resy does not recognise this venue id"
                : "Resy could not be reached",
      };
    } else if (!cal.lastCalendarDay || cal.lastCalendarDay < today) {
      value = { ok: false, reason: "Resy shows no open booking window for this restaurant" };
    } else {
      value = {
        ok: true,
        lastBookableDate: cal.lastCalendarDay,
        nextDateToOpen: addDays(cal.lastCalendarDay, 1),
        availableDates: cal.availableDates,
      };
      cache.set(key, { at: Date.now(), value });
      if (cache.size > 200) cache.delete(cache.keys().next().value as string);
    }
    windows[id] = value;
  }

  return NextResponse.json({ asOf: new Date().toISOString(), windows }, { headers: { "Cache-Control": "no-store" } });
}
