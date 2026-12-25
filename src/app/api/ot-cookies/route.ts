import { NextResponse } from "next/server";
import { requireSession, requireSessionOrSyncToken } from "@/lib/auth";
import { clearSyncedCookies, sanitizeCookieString, saveSyncedCookies, syncedCookieStatus } from "@/lib/syncedCookies";

// The sync script runs on opentable.com, so the POST is cross-origin. It carries
// no session cookie; it authenticates with a short-lived sync token instead.
const CORS = {
  "Access-Control-Allow-Origin": "https://www.opentable.com",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "600",
  Vary: "Origin",
};

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

/** POST — store the caller's opentable.com cookies. Body: { cookies, syncToken? } */
export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as { cookies?: unknown; syncToken?: unknown } | null;
  const auth = requireSessionOrSyncToken(request, body?.syncToken, "sync:ot-cookies", CORS);
  if (!auth.ok) return auth.response;

  const clean = sanitizeCookieString(body?.cookies);
  if (!clean) {
    return NextResponse.json(
      { ok: false, error: "No usable cookies in the request. Run the script on opentable.com while signed in." },
      { status: 400, headers: CORS },
    );
  }
  try {
    const saved = await saveSyncedCookies("opentable", auth.userKey, clean.raw, clean.count);
    if (!saved) {
      return NextResponse.json({ ok: false, error: "Storage is not configured on the server." }, { status: 503, headers: CORS });
    }
    return NextResponse.json({ ok: true, count: clean.count }, { headers: CORS });
  } catch (err) {
    console.error("[OTCookieSync] Error:", err instanceof Error ? err.message : err);
    return NextResponse.json({ ok: false, error: "Could not save cookies." }, { status: 500, headers: CORS });
  }
}

/** GET — sync status for the signed-in user. */
export async function GET(request: Request) {
  const session = requireSession(request);
  if (!session.ok) return session.response;
  return NextResponse.json(await syncedCookieStatus("opentable", session.userKey));
}

/** DELETE — forget the signed-in user's synced cookies. */
export async function DELETE(request: Request) {
  const session = requireSession(request);
  if (!session.ok) return session.response;
  await clearSyncedCookies("opentable", session.userKey);
  return NextResponse.json({ ok: true });
}
