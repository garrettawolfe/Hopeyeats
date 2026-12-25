/**
 * /api/cf-sync — bridge between the app and the Cloudflare Worker that books at
 * drop time without a browser open.
 *
 * Env: RESY_RELAY_URL (the Worker's URL), RESY_RELAY_SECRET (must equal the
 * Worker's RELAY_SECRET secret).
 */

import { NextResponse } from "next/server";
import { requireSession } from "@/lib/auth";
import { isValidNtfyTopic } from "@/lib/notifications";
import { addDays, nyDateString, nyTimeString } from "@/lib/nyTime";
import { fetchVenueCalendar, hasValidCookies, warmUpImperva } from "@/lib/resyApi";
import { validateResyToken } from "@/lib/resyBooking";
import type { TimeFilters } from "@/lib/slotFilters";
import { advanceDaysFromCalendar, buildWorkerRestaurants } from "@/lib/workerSync";

function workerConfig(): { url: string; secret: string } | { error: string } {
  const url = process.env.RESY_RELAY_URL?.trim();
  const secret = process.env.RESY_RELAY_SECRET?.trim();
  if (!url) return { error: "RESY_RELAY_URL is not set on the server." };
  if (!secret) return { error: "RESY_RELAY_SECRET is not set on the server." };
  if (!/^https:\/\//i.test(url)) return { error: "RESY_RELAY_URL must be an https URL." };
  return { url: url.replace(/\/+$/, ""), secret };
}

/** POST — push the caller's Resy login, preferences and chosen restaurants to the Worker. */
export async function POST(request: Request) {
  const session = requireSession(request);
  if (!session.ok) return session.response;

  const cfg = workerConfig();
  if ("error" in cfg) return NextResponse.json({ error: cfg.error }, { status: 503 });

  const body = (await request.json().catch(() => null)) as {
    authToken?: string;
    ntfyTopic?: string;
    restaurants?: Array<{ id: string; partySize?: number }>;
    prefs?: TimeFilters;
  } | null;
  if (!body?.authToken) return NextResponse.json({ error: "Connect your Resy account first" }, { status: 400 });

  const resy = await validateResyToken(body.authToken);
  if ("error" in resy) {
    return NextResponse.json(
      { error: resy.invalid ? "Resy says your saved login has expired. Reconnect Resy, then sync again." : `Could not confirm your Resy login right now (${resy.error}). Nothing was synced.` },
      { status: resy.invalid ? 400 : 502 },
    );
  }
  if (resy.paymentMethodId == null) return NextResponse.json({ error: "Your Resy account has no payment method on file." }, { status: 400 });

  const { accepted, rejected } = buildWorkerRestaurants(Array.isArray(body.restaurants) ? body.restaurants.slice(0, 40) : []);
  // Take each restaurant's advance window from what Resy shows right now rather
  // than trusting the data file: an off-by-one there would aim at the wrong date.
  const today = nyDateString();
  const nowTime = nyTimeString();
  const notes: string[] = [];
  if (accepted.length > 0 && !hasValidCookies()) await warmUpImperva();
  for (const r of accepted) {
    const cal = await fetchVenueCalendar(r.resyVenueId, today, addDays(today, 60), r.partySize).catch(() => null);
    if (cal?.ok && cal.lastCalendarDay) {
      const live = advanceDaysFromCalendar(today, cal.lastCalendarDay, nowTime, r.dropTime);
      if (live !== null && live !== r.advanceDays) {
        notes.push(`${r.name}: Resy currently releases ${live} days ahead (saved data said ${r.advanceDays}); using ${live}.`);
        r.advanceDays = live;
      }
    } else {
      notes.push(`${r.name}: could not read the booking window from Resy just now; using ${r.advanceDays} days ahead from saved data.`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  const prefs = {
    preferredDays: body.prefs?.preferredDays ?? [],
    dayTimeWindows: body.prefs?.dayTimeWindows ?? {},
    blackoutDates: (body.prefs?.blackoutDates ?? []).map((b) => b.date),
  };

  const start = Date.now();
  try {
    const res = await fetch(`${cfg.url}/config`, {
      method: "POST",
      signal: AbortSignal.timeout(15_000),
      headers: { "Content-Type": "application/json", "X-API-Key": cfg.secret },
      body: JSON.stringify({
        authToken: body.authToken,
        paymentMethodId: resy.paymentMethodId,
        ...(isValidNtfyTopic(body.ntfyTopic) ? { ntfyTopic: body.ntfyTopic } : {}),
        prefs,
        restaurants: accepted,
      }),
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string; restaurantCount?: number; rejected?: Array<{ id: string; name: string; reason: string }> };
    if (!res.ok) {
      console.error(`[CFSync] Worker returned ${res.status} in ${Date.now() - start}ms`);
      const hint = res.status === 401 ? " (RESY_RELAY_SECRET does not match the Worker's RELAY_SECRET)" : res.status === 503 ? " (the Worker has no RELAY_SECRET set)" : "";
      return NextResponse.json({ error: `Worker error ${res.status}${hint}${data.error ? `: ${data.error}` : ""}` }, { status: 502 });
    }
    return NextResponse.json({
      ok: true,
      restaurantCount: data.restaurantCount ?? accepted.length,
      rejected: [...rejected, ...(data.rejected ?? [])],
      notes,
    });
  } catch (err) {
    console.error("[CFSync] Fetch error:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "Could not reach the Cloudflare Worker." }, { status: 502 });
  }
}

/** GET — Worker status (no secrets). */
export async function GET(request: Request) {
  const session = requireSession(request);
  if (!session.ok) return session.response;

  const cfg = workerConfig();
  if ("error" in cfg) return NextResponse.json({ reachable: false, configured: false, reason: cfg.error });

  try {
    const res = await fetch(`${cfg.url}/status`, {
      signal: AbortSignal.timeout(10_000),
      headers: { "X-API-Key": cfg.secret, "Cache-Control": "no-cache" },
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const reason = res.status === 401
        ? "The Worker rejected the server's key (RESY_RELAY_SECRET does not match RELAY_SECRET)."
        : res.status === 503
          ? "The Worker has no RELAY_SECRET set."
          : res.status === 404
            ? "The deployed Worker is an older version — redeploy cf-worker."
            : `Worker answered HTTP ${res.status}.`;
      return NextResponse.json({ reachable: true, configured: false, reason });
    }
    return NextResponse.json({ reachable: true, ...data });
  } catch {
    return NextResponse.json({ reachable: false, configured: false, reason: "Could not reach the Cloudflare Worker." });
  }
}
