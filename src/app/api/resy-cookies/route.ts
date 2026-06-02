import { NextResponse } from "next/server";
import { saveBrowserCookies, getBrowserCookieStatus } from "@/lib/scheduledSnipes";

// Allow bookmarklet running on resy.com to POST here
const CORS = {
  "Access-Control-Allow-Origin": "https://resy.com",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

/** POST — receives cookies (and optionally auth token) from the in-app sync modal */
export async function POST(request: Request) {
  try {
    const { cookies, localStorage: ls, authToken } = await request.json() as {
      cookies: string;
      localStorage: Record<string, string>;
      authToken?: string;
    };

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

    await saveBrowserCookies(cookies || "", parsed, ls || {});
    console.log(`[CookieSync] Saved ${Object.keys(parsed).length} cookies from browser`);

    return NextResponse.json({
      ok: true,
      count: Object.keys(parsed).length,
      authToken: authToken || null,
    }, { headers: CORS });
  } catch (err) {
    console.error("[CookieSync] Error:", err);
    return NextResponse.json({ ok: false, error: String(err) }, { status: 500, headers: CORS });
  }
}

/** GET — returns current sync status (polled by the in-app modal) */
export async function GET() {
  try {
    const status = await getBrowserCookieStatus();
    return NextResponse.json(status);
  } catch {
    return NextResponse.json({ synced: false });
  }
}
