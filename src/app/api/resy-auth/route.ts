import { NextResponse } from "next/server";
import { requireSession } from "@/lib/auth";
import { resyLogin, validateResyToken } from "@/lib/resyBooking";

/**
 * POST /api/resy-auth
 * Validate a Resy auth token, or exchange a Resy email + password for one.
 *
 * Body: { authToken }          — validate a token copied from resy.com
 * Body: { email, password }    — log in (Resy often refuses automated logins)
 *
 * The server keeps nothing: the browser stores the token and sends it with each
 * request that needs it. Signing out of Resy is therefore purely client-side.
 */
export async function POST(request: Request) {
  const session = requireSession(request);
  if (!session.ok) return session.response;

  try {
    const { email, password, authToken } = (await request.json()) as {
      email?: string;
      password?: string;
      authToken?: string;
    };

    if (typeof authToken === "string" && authToken.trim()) {
      const result = await validateResyToken(authToken.trim());
      if ("error" in result) {
        // 401 = Resy rejected the token. 502 = we could not find out; the token may be fine.
        return NextResponse.json(
          { authenticated: false, invalid: result.invalid, error: result.error },
          { status: result.invalid ? 401 : 502 },
        );
      }
      return NextResponse.json({
        authenticated: true,
        firstName: result.firstName,
        lastName: result.lastName,
        email: result.email,
        hasPaymentMethod: result.paymentMethodId !== null,
        paymentMethodId: result.paymentMethodId,
        authToken: authToken.trim(),
      });
    }

    if (!email || !password) {
      return NextResponse.json({ authenticated: false, error: "Email and password, or auth token required" }, { status: 400 });
    }

    const auth = await resyLogin(email, password);
    if (!auth) {
      return NextResponse.json(
        { authenticated: false, error: "Login failed — Resy did not return an auth token. Use the auth token method instead." },
        { status: 401 },
      );
    }
    if ("error" in auth) {
      return NextResponse.json(
        { authenticated: false, error: `${auth.error} — Resy often blocks automated logins; use the auth token method instead.` },
        { status: 401 },
      );
    }

    return NextResponse.json({
      authenticated: true,
      firstName: auth.firstName,
      lastName: auth.lastName,
      email: auth.email,
      hasPaymentMethod: auth.paymentMethodId !== null,
      paymentMethodId: auth.paymentMethodId,
      authToken: auth.authToken,
    });
  } catch (err) {
    console.error("[Auth] Error:", err instanceof Error ? err.message : err);
    return NextResponse.json({ authenticated: false, error: "Auth error" }, { status: 500 });
  }
}
