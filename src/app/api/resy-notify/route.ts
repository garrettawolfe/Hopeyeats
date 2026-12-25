import { resyFetch } from "@/lib/resyFetch";
import { NextResponse } from "next/server";
import { restaurants } from "@/data/restaurants";
import { requireSession } from "@/lib/auth";
import { parseTime24, nyDateString } from "@/lib/nyTime";
import { listNotifyRecords, notifyRecordId, removeNotifyRecord, saveNotifyRecords, type NotifyRecord } from "@/lib/notifyRecords";
import { buildHeaders, warmUpImperva, warmUpVenue } from "@/lib/resyApi";
import { loadSyncedCookies } from "@/lib/syncedCookies";

const RESY_API_BASE = "https://api.resy.com";
const MAX_REQUESTS_PER_CALL = 60;

/**
 * POST /api/resy-notify
 * Places Resy "Notify Me" requests (Resy's own waitlist alert) on the caller's
 * Resy account for restaurant × date × time combinations.
 *
 * Body: { restaurantIds: string[], dates: string[], partySize: number,
 *         dateTimes?: Record<date, string[]>, authToken: string }
 */
export async function POST(request: Request) {
  const session = requireSession(request);
  if (!session.ok) return session.response;

  const t0 = Date.now();
  const serverLogs: string[] = [];
  const log = (msg: string) => {
    console.log(`[Notify] ${msg}`);
    serverLogs.push(`${new Date().toISOString().slice(11, 19)} ${msg}`);
  };

  try {
    const body = (await request.json().catch(() => null)) as {
      restaurantIds?: string[];
      dates?: string[];
      partySize?: number;
      dateTimes?: Record<string, string | string[]>;
      authToken?: string;
    } | null;
    const authToken = body?.authToken;
    if (!authToken) {
      return NextResponse.json({ error: "Connect your Resy account first" }, { status: 401 });
    }
    const partySize = Number.isInteger(body?.partySize) && body!.partySize! >= 1 && body!.partySize! <= 10 ? body!.partySize! : 2;
    const today = nyDateString();
    const dates = (Array.isArray(body?.dates) ? body!.dates : []).filter(
      (d): d is string => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) && d >= today,
    );
    const restaurantIds = Array.isArray(body?.restaurantIds) ? body!.restaurantIds : [];
    if (restaurantIds.length === 0 || dates.length === 0) {
      return NextResponse.json({ error: "Select at least one restaurant and one upcoming date" }, { status: 400 });
    }

    const targets = restaurants.filter((r) => restaurantIds.includes(r.id) && r.resyVenueId);
    if (targets.length === 0) {
      return NextResponse.json({ error: "No valid Resy restaurants found" }, { status: 400 });
    }

    // Build the work list up front so the size limit is enforced before anything is sent.
    const work: Array<{ restaurant: (typeof targets)[number]; date: string; time?: string }> = [];
    for (const restaurant of targets) {
      for (const date of dates) {
        const raw = body?.dateTimes?.[date];
        const times = (Array.isArray(raw) ? raw : raw ? [raw] : []).filter((t) => parseTime24(t) !== null);
        if (times.length === 0) work.push({ restaurant, date });
        else for (const time of times) work.push({ restaurant, date, time });
      }
    }
    if (work.length > MAX_REQUESTS_PER_CALL) {
      return NextResponse.json({ error: `Too many requests in one call (${work.length}); the limit is ${MAX_REQUESTS_PER_CALL}.` }, { status: 400 });
    }

    const browserCookies = (await loadSyncedCookies("resy", session.userKey))?.raw;
    if (browserCookies) log("Using your synced resy.com cookies");

    await warmUpImperva();

    type NotifyResult = { restaurantId: string; restaurantName: string; date: string; time?: string; success: boolean; error?: string };
    const results: NotifyResult[] = [];
    const records: NotifyRecord[] = [];
    let lastVenue = "";

    for (const { restaurant, date, time } of work) {
      if (restaurant.resyUrl && restaurant.id !== lastVenue) {
        lastVenue = restaurant.id;
        await warmUpVenue(restaurant.resyUrl);
        await new Promise((r) => setTimeout(r, 300));
      }
      const label = `${restaurant.name} ${date}${time ? " " + time : ""}`;
      const outcome = await placeNotify(authToken, restaurant.resyVenueId!, date, partySize, time, restaurant.resyUrl ?? undefined, browserCookies);
      log(outcome.success ? `✓ ${label}` : `✗ ${label} — ${outcome.error}`);
      results.push({ restaurantId: restaurant.id, restaurantName: restaurant.name, date, time, success: outcome.success, error: outcome.error });
      records.push({
        id: notifyRecordId(restaurant.id, date, time, partySize),
        restaurantId: restaurant.id,
        restaurantName: restaurant.name,
        venueId: restaurant.resyVenueId!,
        date,
        ...(time ? { time } : {}),
        partySize,
        placedAt: new Date().toISOString(),
        status: outcome.success ? "placed" : "failed",
        ...(outcome.error ? { error: outcome.error } : {}),
      });
      await new Promise((r) => setTimeout(r, 600 + Math.random() * 400));
    }

    try {
      await saveNotifyRecords(session.userKey, records);
    } catch {
      log("Warning: could not save the request log (storage unavailable)");
    }

    const placed = results.filter((r) => r.success).length;
    const failed = results.length - placed;
    log(`DONE in ${Date.now() - t0}ms — placed=${placed} failed=${failed}`);
    return NextResponse.json({ placed, failed, results, serverLogs });
  } catch (err) {
    console.error("[Notify] Error:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "Notify error" }, { status: 500 });
  }
}

/** GET /api/resy-notify — the signed-in user's notify log */
export async function GET(request: Request) {
  const session = requireSession(request);
  if (!session.ok) return session.response;
  try {
    return NextResponse.json({ records: await listNotifyRecords(session.userKey) });
  } catch {
    return NextResponse.json({ records: [], error: "Could not load the notify log" }, { status: 502 });
  }
}

/**
 * DELETE /api/resy-notify — remove an entry from this app's log.
 * (This does not cancel the notify on Resy; do that on resy.com.)
 */
export async function DELETE(request: Request) {
  const session = requireSession(request);
  if (!session.ok) return session.response;
  try {
    const { id } = (await request.json()) as { id?: string };
    if (!id) return NextResponse.json({ error: "id required" }, { status: 400 });
    await removeNotifyRecord(session.userKey, id);
    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json({ error: "Delete error" }, { status: 500 });
  }
}

async function placeNotify(
  authToken: string,
  venueId: number,
  date: string,
  partySize: number,
  timePreferred: string | undefined,
  venueUrl: string | undefined,
  browserCookies: string | undefined,
): Promise<{ success: boolean; error?: string }> {
  const structData = {
    day: date,
    num_seats: partySize,
    venue_id: venueId,
    ...(timePreferred ? { time_slot: `${timePreferred}:00` } : {}),
  };

  // /3/notify only accepts form-encoded bodies.
  const formBody = new URLSearchParams({
    venue_id: venueId.toString(),
    day: date,
    num_seats: partySize.toString(),
    struct_data: JSON.stringify(structData),
    ...(timePreferred ? { time_preferred: `${timePreferred}:00` } : {}),
  }).toString();

  const headers = buildHeaders(authToken);
  headers["Content-Type"] = "application/x-www-form-urlencoded";
  if (venueUrl) headers["Referer"] = venueUrl;
  if (browserCookies) headers["Cookie"] = browserCookies;

  try {
    const res = await resyFetch(`${RESY_API_BASE}/3/notify`, {
      method: "POST",
      headers,
      body: formBody,
      signal: AbortSignal.timeout(15_000),
    });
    if (res.ok) return { success: true };
    if (res.status === 409) return { success: true }; // already on the notify list

    const text = await res.text().catch(() => "");
    if (res.status === 401 || res.status === 419) {
      return { success: false, error: "Resy rejected your login — reconnect Resy in Settings" };
    }
    if (res.status === 403 || (res.status >= 500 && !text.trim().startsWith("{"))) {
      return { success: false, error: `Blocked by Resy's bot protection (HTTP ${res.status}). Place this notify on resy.com instead.` };
    }
    return { success: false, error: `HTTP ${res.status}${text ? `: ${text.slice(0, 160)}` : ""}` };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}
