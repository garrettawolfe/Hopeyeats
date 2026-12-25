/**
 * Server-side app authentication.
 *
 * One shared password (APP_PASSWORD env var) gates the whole app. A successful
 * login sets a signed, HttpOnly session cookie. Every API route calls
 * requireSession() first; the only exemptions are /api/session (login itself)
 * and /api/cron/* (which verify QStash signatures instead).
 *
 * If APP_PASSWORD is missing or unusable the app FAILS CLOSED: every guarded
 * route answers 503 with a message that says what to set.
 *
 * Tokens are "v1.<base64url payload>.<base64url HMAC-SHA256>". The same format
 * is used for short-lived, single-purpose sync tokens (see issueSyncToken).
 */

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE = "hy_session";
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
export const SYNC_TOKEN_TTL_SECONDS = 10 * 60; // 10 minutes
const MIN_PASSWORD_LENGTH = 10;

// SHA-256 of the password that used to be hardcoded in the client bundle and is
// therefore public in the git history. It must never be accepted again.
const LEAKED_PASSWORD_SHA256 = "bb268f80b7a780b35454ba9f98ab60f4c266c805dada0be992a35e13dd934a7d";

export type TokenScope = "session" | "sync:ot-cookies";

export interface TokenPayload {
  /** user (profile) name */
  u: string;
  /** expiry, unix seconds */
  exp: number;
  /** scope */
  s: TokenScope;
}

export type AuthConfig =
  | { ok: true; password: string; signingKey: Buffer }
  | { ok: false; reason: string };

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Read and validate auth configuration from the environment. */
export function getAuthConfig(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const password = env.APP_PASSWORD ?? "";
  if (!password) {
    return {
      ok: false,
      reason:
        "Server is not configured: set the APP_PASSWORD environment variable (at least 10 characters) and redeploy.",
    };
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    return {
      ok: false,
      reason: `Server is not configured: APP_PASSWORD must be at least ${MIN_PASSWORD_LENGTH} characters.`,
    };
  }
  if (sha256Hex(password) === LEAKED_PASSWORD_SHA256) {
    return {
      ok: false,
      reason:
        "Server is not configured: APP_PASSWORD is the old password that was published in the public repository. Choose a new one.",
    };
  }
  const secret = env.SESSION_SECRET ?? "";
  const signingKey =
    secret.length >= 16
      ? Buffer.from(secret, "utf8")
      : // Derived from the password, so changing the password signs everyone out.
        createHmac("sha256", password).update("hopeyeats/session-key/v1").digest();
  return { ok: true, password, signingKey };
}

/** Constant-time password comparison (compares fixed-length digests). */
export function passwordMatches(input: unknown, config: AuthConfig): boolean {
  if (!config.ok || typeof input !== "string") return false;
  const a = createHash("sha256").update(input, "utf8").digest();
  const b = createHash("sha256").update(config.password, "utf8").digest();
  return timingSafeEqual(a, b);
}

function b64url(buf: Buffer): string {
  return buf.toString("base64url");
}

function sign(body: string, key: Buffer): Buffer {
  return createHmac("sha256", key).update(body, "utf8").digest();
}

export function signToken(payload: TokenPayload, key: Buffer): string {
  const body = `v1.${b64url(Buffer.from(JSON.stringify(payload), "utf8"))}`;
  return `${body}.${b64url(sign(body, key))}`;
}

/** Verify signature, expiry and scope. Returns the payload or null. */
export function verifyToken(
  token: unknown,
  scope: TokenScope,
  key: Buffer,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): TokenPayload | null {
  if (typeof token !== "string" || token.length > 2048) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return null;
  const body = `${parts[0]}.${parts[1]}`;
  let given: Buffer;
  try {
    given = Buffer.from(parts[2], "base64url");
  } catch {
    return null;
  }
  const expected = sign(body, key);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as TokenPayload;
    if (typeof payload.u !== "string" || typeof payload.exp !== "number") return null;
    if (payload.s !== scope) return null;
    if (payload.exp <= nowSeconds) return null;
    return payload;
  } catch {
    return null;
  }
}

/** Normalise a display name typed on the login form. Returns null if unusable. */
export function sanitizeUserName(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const name = input.trim().replace(/\s+/g, " ");
  if (name.length < 1 || name.length > 40) return null;
  if (!/^[\p{L}\p{N} .'_-]+$/u.test(name)) return null;
  return name;
}

/** Stable key for per-user server-side storage. */
export function userKey(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, "_");
}

export function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return null;
}

export function sessionCookieHeader(token: string, maxAgeSeconds: number): string {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`;
}

export function issueSessionToken(user: string, config: AuthConfig & { ok: true }): string {
  return signToken(
    { u: user, exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS, s: "session" },
    config.signingKey,
  );
}

/** Short-lived token for the cross-origin cookie-sync script. Grants one scope only. */
export function issueSyncToken(
  user: string,
  scope: Exclude<TokenScope, "session">,
  config: AuthConfig & { ok: true },
): { token: string; expiresAt: number } {
  const exp = Math.floor(Date.now() / 1000) + SYNC_TOKEN_TTL_SECONDS;
  return { token: signToken({ u: user, exp, s: scope }, config.signingKey), expiresAt: exp };
}

function json(body: unknown, status: number, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });
}

/**
 * Reject cross-site state-changing requests. Browsers always send Origin on
 * cross-origin POST/PUT/DELETE; if it is present it must match the host the
 * request was addressed to.
 */
export function isSameOrigin(request: Request): boolean {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return true;
  const origin = request.headers.get("origin");
  if (!origin) return true; // non-browser client; it still needs the session cookie
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    return false;
  }
  const hosts = new Set<string>();
  for (const h of [request.headers.get("x-forwarded-host"), request.headers.get("host")]) {
    if (h) hosts.add(h.split(",")[0].trim().toLowerCase());
  }
  try {
    hosts.add(new URL(request.url).host.toLowerCase());
  } catch {
    /* ignore */
  }
  return hosts.has(originHost.toLowerCase());
}

export type GuardResult =
  | { ok: true; user: string; userKey: string }
  | { ok: false; response: Response };

/**
 * The one guard every non-exempt API route calls first.
 *
 *   const session = requireSession(request);
 *   if (!session.ok) return session.response;
 */
export function requireSession(request: Request, extraHeaders?: Record<string, string>): GuardResult {
  const config = getAuthConfig();
  if (!config.ok) {
    return { ok: false, response: json({ error: config.reason, code: "auth_not_configured" }, 503, extraHeaders) };
  }
  if (!isSameOrigin(request)) {
    return { ok: false, response: json({ error: "Cross-site request rejected", code: "bad_origin" }, 403, extraHeaders) };
  }
  const payload = verifyToken(readCookie(request, SESSION_COOKIE), "session", config.signingKey);
  if (!payload) {
    return { ok: false, response: json({ error: "Not signed in", code: "unauthenticated" }, 401, extraHeaders) };
  }
  return { ok: true, user: payload.u, userKey: userKey(payload.u) };
}

/**
 * Guard for the cookie-sync endpoint, which a script running on another site
 * calls. Accepts a normal session, or a valid short-lived sync token for
 * exactly this scope. The sync token grants nothing else.
 */
export function requireSessionOrSyncToken(
  request: Request,
  syncToken: unknown,
  scope: Exclude<TokenScope, "session">,
  extraHeaders?: Record<string, string>,
): GuardResult {
  const config = getAuthConfig();
  if (!config.ok) {
    return { ok: false, response: json({ error: config.reason, code: "auth_not_configured" }, 503, extraHeaders) };
  }
  if (syncToken !== undefined && syncToken !== null && syncToken !== "") {
    const payload = verifyToken(syncToken, scope, config.signingKey);
    if (!payload) {
      return {
        ok: false,
        response: json({ error: "Sync token is invalid or expired. Generate a new script in Settings.", code: "bad_sync_token" }, 401, extraHeaders),
      };
    }
    return { ok: true, user: payload.u, userKey: userKey(payload.u) };
  }
  return requireSession(request, extraHeaders);
}

// ─── Login throttling ────────────────────────────────────────────────────────

const MAX_ATTEMPTS = 8;
const ATTEMPT_WINDOW_MS = 10 * 60 * 1000;
const attempts = new Map<string, { count: number; resetAt: number }>();

/**
 * The caller's address as seen by the hosting edge. The left-most
 * X-Forwarded-For entry is whatever the client chose to send, so it is not
 * used: the edge's own header (X-Real-IP) or the last hop it appended is.
 */
export function clientIp(request: Request): string {
  const real = request.headers.get("x-real-ip");
  if (real) return real.trim();
  const xff = request.headers.get("x-forwarded-for");
  if (xff) {
    const hops = xff.split(",").map((h) => h.trim()).filter(Boolean);
    if (hops.length > 0) return hops[hops.length - 1];
  }
  return "unknown";
}

/** All failed logins, whatever their source: a backstop if per-address limits are evaded. */
const GLOBAL_KEY = "*";
const GLOBAL_MAX_ATTEMPTS = 150;

/** Returns seconds to wait if the caller is locked out, else 0. */
function lockoutFor(key: string, max: number, now: number): number {
  const entry = attempts.get(key);
  if (!entry) return 0;
  if (now >= entry.resetAt) {
    attempts.delete(key);
    return 0;
  }
  return entry.count >= max ? Math.ceil((entry.resetAt - now) / 1000) : 0;
}

export function loginLockoutSeconds(ip: string, now: number = Date.now()): number {
  return Math.max(lockoutFor(ip, MAX_ATTEMPTS, now), lockoutFor(GLOBAL_KEY, GLOBAL_MAX_ATTEMPTS, now));
}

function bump(key: string, now: number): void {
  const entry = attempts.get(key);
  if (!entry || now >= entry.resetAt) {
    attempts.set(key, { count: 1, resetAt: now + ATTEMPT_WINDOW_MS });
  } else {
    entry.count++;
  }
}

export function recordLoginFailure(ip: string, now: number = Date.now()): void {
  bump(ip, now);
  bump(GLOBAL_KEY, now);
  if (attempts.size > 5000) {
    for (const [key, value] of attempts) if (now >= value.resetAt) attempts.delete(key);
  }
}

export function clearLoginFailures(ip: string): void {
  attempts.delete(ip);
}

/** Test helper. */
export function _resetLoginThrottle(): void {
  attempts.clear();
}

// ─── Secrets at rest ─────────────────────────────────────────────────────────
// Resy tokens that must outlive a request (scheduled snipes) are stored in
// Redis encrypted with a key derived from the signing key, so a leaked Redis
// dump or read-only token does not hand over a bookable Resy session.

function sealingKey(config: AuthConfig & { ok: true }): Buffer {
  return createHmac("sha256", config.signingKey).update("hopeyeats/seal-key/v1").digest();
}

/** Encrypt a secret for storage. Output: "s1.<iv>.<tag>.<ciphertext>" (base64url). */
export function sealSecret(plaintext: string, config: AuthConfig = getAuthConfig()): string {
  if (!config.ok) throw new Error(config.reason);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", sealingKey(config), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return `s1.${b64url(iv)}.${b64url(cipher.getAuthTag())}.${b64url(ciphertext)}`;
}

/** Decrypt a sealed secret. Returns null if it cannot be opened (wrong key, tampered). */
export function openSecret(sealed: unknown, config: AuthConfig = getAuthConfig()): string | null {
  if (!config.ok || typeof sealed !== "string") return null;
  const parts = sealed.split(".");
  if (parts.length !== 4 || parts[0] !== "s1") return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", sealingKey(config), Buffer.from(parts[1], "base64url"));
    decipher.setAuthTag(Buffer.from(parts[2], "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(parts[3], "base64url")), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}
