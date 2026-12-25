import { NextResponse } from "next/server";
import { requireSession } from "@/lib/auth";
import { clearSyncedCookies, sanitizeCookieString, saveSyncedCookies, syncedCookieStatus } from "@/lib/syncedCookies";

// Same-origin only: the user copies the cookie text on resy.com and pastes it
// into this app, so no CORS and no cross-site token are needed.

/** POST — store the signed-in user's resy.com cookies. Body: { cookies } */
export async function POST(request: Request) {
  const session = requireSession(request);
  if (!session.ok) return session.response;

  const body = (await request.json().catch(() => null)) as { cookies?: unknown } | null;
  const clean = sanitizeCookieString(body?.cookies);
  if (!clean) {
    return NextResponse.json({ ok: false, error: "No usable cookies found in what you pasted." }, { status: 400 });
  }
  try {
    const saved = await saveSyncedCookies("resy", session.userKey, clean.raw, clean.count);
    if (!saved) return NextResponse.json({ ok: false, error: "Storage is not configured on the server." }, { status: 503 });
    return NextResponse.json({ ok: true, count: clean.count });
  } catch (err) {
    console.error("[CookieSync] Error:", err instanceof Error ? err.message : err);
    return NextResponse.json({ ok: false, error: "Could not save cookies." }, { status: 500 });
  }
}

/** GET — sync status for the signed-in user. */
export async function GET(request: Request) {
  const session = requireSession(request);
  if (!session.ok) return session.response;
  return NextResponse.json(await syncedCookieStatus("resy", session.userKey));
}

/** DELETE — forget the signed-in user's synced cookies. */
export async function DELETE(request: Request) {
  const session = requireSession(request);
  if (!session.ok) return session.response;
  await clearSyncedCookies("resy", session.userKey);
  return NextResponse.json({ ok: true });
}
