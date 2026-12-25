import { NextResponse } from "next/server";
import { saveOTCookies, getOTCookieStatus } from "@/lib/scheduledSnipes";

const CORS = {
  "Access-Control-Allow-Origin": "https://www.opentable.com",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

export async function POST(request: Request) {
  try {
    const { cookies } = await request.json() as { cookies: string };

    const parsed: Record<string, string> = {};
    if (cookies) {
      for (const pair of cookies.split(";")) {
        const idx = pair.indexOf("=");
        if (idx === -1) continue;
        const key = pair.slice(0, idx).trim();
        const val = pair.slice(idx + 1).trim();
        if (key) {
          try { parsed[key] = decodeURIComponent(val); } catch { parsed[key] = val; }
        }
      }
    }

    await saveOTCookies(cookies || "", parsed);
    console.log(`[OTCookieSync] Saved ${Object.keys(parsed).length} OpenTable cookies`);

    return NextResponse.json({ ok: true, count: Object.keys(parsed).length }, { headers: CORS });
  } catch (err) {
    console.error("[OTCookieSync] Error:", err);
    return NextResponse.json({ ok: false, error: String(err) }, { status: 500, headers: CORS });
  }
}

export async function GET() {
  try {
    const status = await getOTCookieStatus();
    return NextResponse.json(status);
  } catch {
    return NextResponse.json({ synced: false });
  }
}
