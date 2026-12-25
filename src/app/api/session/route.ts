import { NextResponse } from "next/server";
import {
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  clearLoginFailures,
  clientIp,
  getAuthConfig,
  isSameOrigin,
  issueSessionToken,
  loginLockoutSeconds,
  passwordMatches,
  readCookie,
  recordLoginFailure,
  sanitizeUserName,
  sessionCookieHeader,
  verifyToken,
} from "@/lib/auth";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * GET /api/session — who am I?
 * Always 200 so the client can tell "signed out" from "server misconfigured".
 */
export async function GET(request: Request) {
  const config = getAuthConfig();
  if (!config.ok) {
    return NextResponse.json({ authenticated: false, configured: false, error: config.reason }, { headers: NO_STORE });
  }
  const payload = verifyToken(readCookie(request, SESSION_COOKIE), "session", config.signingKey);
  if (!payload) {
    return NextResponse.json({ authenticated: false, configured: true }, { headers: NO_STORE });
  }
  return NextResponse.json({ authenticated: true, configured: true, user: payload.u }, { headers: NO_STORE });
}

/** POST /api/session — sign in with { name, password }. */
export async function POST(request: Request) {
  const config = getAuthConfig();
  if (!config.ok) {
    return NextResponse.json({ error: config.reason, code: "auth_not_configured" }, { status: 503, headers: NO_STORE });
  }
  if (!isSameOrigin(request)) {
    return NextResponse.json({ error: "Cross-site request rejected", code: "bad_origin" }, { status: 403, headers: NO_STORE });
  }

  const ip = clientIp(request);
  const wait = loginLockoutSeconds(ip);
  if (wait > 0) {
    return NextResponse.json(
      { error: `Too many attempts. Try again in ${Math.ceil(wait / 60)} minute(s).`, code: "rate_limited" },
      { status: 429, headers: { ...NO_STORE, "Retry-After": String(wait) } },
    );
  }

  // Count the attempt before the first await, so a burst of parallel guesses
  // cannot all pass the check above. A successful login clears it again.
  recordLoginFailure(ip);

  const body = (await request.json().catch(() => null)) as { name?: unknown; password?: unknown } | null;
  const name = sanitizeUserName(body?.name);
  if (!name) {
    return NextResponse.json({ error: "Enter your first name (letters and numbers only).", code: "bad_name" }, { status: 400, headers: NO_STORE });
  }

  if (!passwordMatches(body?.password, config)) {
    await new Promise((resolve) => setTimeout(resolve, 400));
    return NextResponse.json({ error: "Incorrect password.", code: "bad_password" }, { status: 401, headers: NO_STORE });
  }

  clearLoginFailures(ip);
  const token = issueSessionToken(name, config);
  return NextResponse.json(
    { authenticated: true, user: name },
    { headers: { ...NO_STORE, "Set-Cookie": sessionCookieHeader(token, SESSION_TTL_SECONDS) } },
  );
}

/** DELETE /api/session — sign out. */
export async function DELETE(request: Request) {
  if (!isSameOrigin(request)) {
    return NextResponse.json({ error: "Cross-site request rejected", code: "bad_origin" }, { status: 403, headers: NO_STORE });
  }
  return NextResponse.json(
    { authenticated: false },
    { headers: { ...NO_STORE, "Set-Cookie": sessionCookieHeader("", 0) } },
  );
}
