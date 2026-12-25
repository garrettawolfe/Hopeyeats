import { NextResponse } from "next/server";
import { getAuthConfig, issueSyncToken, requireSession } from "@/lib/auth";

/**
 * POST /api/sync-token
 * Issues a 10-minute token that the OpenTable cookie-sync script (which runs on
 * opentable.com, so it cannot send our session cookie) presents to
 * /api/ot-cookies. The token grants that one action and nothing else.
 */
export async function POST(request: Request) {
  const session = requireSession(request);
  if (!session.ok) return session.response;
  const config = getAuthConfig();
  if (!config.ok) return NextResponse.json({ error: config.reason }, { status: 503 });
  const { token, expiresAt } = issueSyncToken(session.user, "sync:ot-cookies", config);
  return NextResponse.json({ token, expiresAt }, { headers: { "Cache-Control": "no-store" } });
}
