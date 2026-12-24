/**
 * POST /api/cf-sync
 * Syncs Resy auth token + restaurant snipe config to the Cloudflare Worker.
 * The Worker handles drop-time auto-booking without needing the browser open.
 */

import { NextRequest, NextResponse } from "next/server";

const CF_WORKER_URL = process.env.RESY_RELAY_URL;
const CF_WORKER_SECRET = process.env.RESY_RELAY_SECRET;

export async function POST(req: NextRequest) {
  if (!CF_WORKER_URL) {
    return NextResponse.json({ error: "RESY_RELAY_URL not configured" }, { status: 503 });
  }

  let body: {
    authToken: string;
    paymentMethodId: number;
    ntfyTopic?: string;
    restaurants: Array<{
      id: string;
      name: string;
      resyVenueId: number;
      advanceDays: number;
      bookingTime: string | null;
      partySize: number;
      preferredTimes: string[];
      enabled: boolean;
    }>;
  };

  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  if (!body.authToken || !body.paymentMethodId) {
    return NextResponse.json({ error: "authToken and paymentMethodId required" }, { status: 400 });
  }

  const url = CF_WORKER_URL.replace(/\/$/, "") + "/config";
  const start = Date.now();

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": CF_WORKER_SECRET ?? "",
      },
      body: JSON.stringify(body),
    });

    const data = await res.json().catch(() => ({}));
    const ms = Date.now() - start;

    if (!res.ok) {
      console.error(`[CFSync] Worker returned ${res.status} in ${ms}ms`, data);
      return NextResponse.json({ error: `Worker error: ${res.status}`, details: data }, { status: 502 });
    }

    console.log(`[CFSync] Synced ${body.restaurants.length} restaurants to CF Worker in ${ms}ms`);
    return NextResponse.json({ ok: true, restaurantCount: body.restaurants.length, ms });
  } catch (err) {
    console.error("[CFSync] Fetch error:", err);
    return NextResponse.json({ error: "Failed to reach CF Worker", details: String(err) }, { status: 502 });
  }
}

export async function GET() {
  if (!CF_WORKER_URL) {
    return NextResponse.json({ configured: false, reason: "RESY_RELAY_URL not set" });
  }

  const url = CF_WORKER_URL.replace(/\/$/, "") + "/status";

  try {
    const res = await fetch(url, {
      headers: { "Cache-Control": "no-cache" },
    });
    const data = await res.json().catch(() => ({}));
    return NextResponse.json({ workerUrl: CF_WORKER_URL, ...data });
  } catch (err) {
    return NextResponse.json({ configured: false, error: String(err) });
  }
}
