/**
 * Resy Booking API — authenticate, get slot details, and auto-book.
 *
 * Flow:
 * 1. Login with email/password → get auth tokens + payment methods
 * 2. Find slot via /4/find (already in resyApi.ts)
 * 3. Get booking token via POST /3/details
 * 4. Book via POST /3/book
 *
 * Nothing in this module remembers "the current user": every function takes the
 * caller's own Resy token.
 */

import { resyFetch } from "@/lib/resyFetch";
import { createHash } from "node:crypto";
import { getCookieHeader, warmUpImperva } from "@/lib/resyApi";
import { nyDateString, nyTimeString } from "@/lib/nyTime";

const RESY_API_BASE = "https://api.resy.com";
const RESY_API_KEY = "VbWk7s3L4KiK5fzlO7JD3Q5EYolJI7n5";

// ─── Types ──────────────────────────────────────────────────────────────────

export interface ResyAuthTokens {
  authToken: string;
  /** Resy's own id (or email) for the account; null if the reply had neither */
  accountId: string | null;
  paymentMethodId: number | null;
  firstName: string;
  lastName: string;
  email: string;
}

export interface BookingResult {
  success: boolean;
  /**
   * true when the request may have reached Resy but we got no usable answer
   * (timeout, network error, 5xx). The table MAY be booked. Callers must check
   * the account's reservations before trying another slot.
   */
  uncertain?: boolean;
  reservationId?: string;
  resyToken?: string;
  error?: string;
  restaurantName?: string;
  date?: string;
  time?: string;
  partySize?: number;
}

export interface SlotDetails {
  bookToken: string;
  cancellationPolicy?: string;
  depositAmount?: number;
}

export interface SlotDetailsError {
  error: string;
}

// ─── Token Validation ───────────────────────────────────────────────────────
// There is deliberately NO module-level "current user". Each request carries its
// own Resy token; nothing here may fall back to another caller's credentials.

function tokenKey(authToken: string): string {
  return createHash("sha256").update(authToken).digest("hex").slice(0, 24);
}

/** Resy's own site cookies, when we have them; it is quicker to refuse requests without. */
function cookieHeader(): Record<string, string> {
  const cookie = getCookieHeader();
  return cookie ? { Cookie: cookie } : {};
}

function accountIdFrom(id: unknown, email: unknown): string | null {
  if ((typeof id === "number" || typeof id === "string") && String(id).trim()) return `id:${String(id).trim()}`;
  if (typeof email === "string" && email.trim()) return `email:${email.trim().toLowerCase()}`;
  return null;
}

/** Small bounded per-token cache helper (token hash → value with expiry). */
function boundedSet<T>(map: Map<string, T>, key: string, value: T, max = 50): void {
  if (map.size >= max && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/**
 * Validate a Resy auth token by fetching the user it belongs to.
 * Returns that user's details; never stores them globally.
 */
export async function validateResyToken(
  authToken: string,
): Promise<ResyAuthTokens | { error: string; /** true only when Resy itself said the token is bad */ invalid: boolean }> {
  try {
    const response = await resyFetch(`${RESY_API_BASE}/2/user`, {
      method: "GET",
      signal: AbortSignal.timeout(8_000),
      headers: {
        Authorization: `ResyAPI api_key="${RESY_API_KEY}"`,
        "X-Resy-Auth-Token": authToken,
        "X-Resy-Universal-Auth": authToken,
        Accept: "application/json",
        Origin: "https://resy.com",
        Referer: "https://resy.com/",
        ...cookieHeader(),
      },
    });

    if (!response.ok) {
      console.error(`[ResyAuth] Token validation failed: ${response.status}`);
      // 401 / 419 mean the token is expired or wrong. Anything else (403 from the
      // WAF, 5xx) says nothing about the token and must not be treated as "invalid".
      const invalid = response.status === 401 || response.status === 419;
      return {
        invalid,
        error: invalid
          ? `Resy says this login is expired or invalid (HTTP ${response.status})`
          : `Resy could not be reached to check the login (HTTP ${response.status})`,
      };
    }

    const data = await response.json();

    const result: ResyAuthTokens = {
      authToken,
      paymentMethodId: data.payment_method_id
        ?? data.payment_methods?.[0]?.id
        ?? null,
      firstName: data.first_name ?? data.bio?.first_name ?? "",
      lastName: data.last_name ?? data.bio?.last_name ?? "",
      email: data.em_address ?? data.bio?.em_address ?? "",
      accountId: accountIdFrom(data.id ?? data.user_id, data.em_address ?? data.bio?.em_address),
    };

    return result;
  } catch (err) {
    console.error("[ResyAuth] Token validation error:", err instanceof Error ? err.message : err);
    return { invalid: false, error: err instanceof Error ? err.message : "Token validation failed" };
  }
}

// ─── Headers ────────────────────────────────────────────────────────────────

// #1/#2: Coherent browser personas for booking requests (UA + Sec-CH-UA + Accept-Language)
const BOOKING_PERSONAS = [
  {
    ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    secChUa: '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
    secChUaMobile: "?0",
    secChUaPlatform: '"macOS"',
    acceptLang: "en-US,en;q=0.9",
  },
  {
    ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    secChUa: '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
    secChUaMobile: "?0",
    secChUaPlatform: '"Windows"',
    acceptLang: "en-US,en;q=0.9,es;q=0.8",
  },
  {
    ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15",
    secChUa: "",  // Safari doesn't send Sec-CH-UA
    secChUaMobile: "",
    secChUaPlatform: "",
    acceptLang: "en-US,en;q=0.9",
  },
];

function buildAuthHeaders(authToken: string, forBooking = false): Record<string, string> {
  const origin = forBooking ? "https://widgets.resy.com" : "https://resy.com";
  const cookieHeaderValue = getCookieHeader();
  const persona = BOOKING_PERSONAS[Math.floor(Math.random() * BOOKING_PERSONAS.length)];

  const headers: Record<string, string> = {
    Authorization: `ResyAPI api_key="${RESY_API_KEY}"`,
    "X-Resy-Auth-Token": authToken,
    "X-Resy-Universal-Auth": authToken,
    Accept: "application/json",
    "Content-Type": "application/x-www-form-urlencoded",
    Origin: origin,
    Referer: `${origin}/`,
    "X-Origin": origin,
    "Cache-Control": "no-cache",
    "User-Agent": persona.ua,
    "Accept-Language": persona.acceptLang,  // #2: Rotated
    "Accept-Encoding": "gzip, deflate, br",
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "same-site",
  };
  // #1: Sec-CH-UA headers (Chrome only, Safari doesn't send them)
  if (persona.secChUa) {
    headers["Sec-CH-UA"] = persona.secChUa;
    headers["Sec-CH-UA-Mobile"] = persona.secChUaMobile;
    headers["Sec-CH-UA-Platform"] = persona.secChUaPlatform;
  }
  if (cookieHeaderValue) {
    headers["Cookie"] = cookieHeaderValue;
  }
  return headers;
}

// ─── Step 1: Login ──────────────────────────────────────────────────────────

/**
 * Authenticate with Resy using email/password.
 * Returns auth tokens and payment method info needed for booking.
 */
export async function resyLogin(
  email: string,
  password: string,
): Promise<ResyAuthTokens | { error: string } | null> {
  try {
    // Try JSON body first (Resy's current API format)
    let response = await resyFetch(`${RESY_API_BASE}/3/auth/password`, {
      method: "POST",
      headers: {
        Authorization: `ResyAPI api_key="${RESY_API_KEY}"`,
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: "https://resy.com",
        Referer: "https://resy.com/",
      },
      body: JSON.stringify({ email, password }),
    });

    // If JSON fails with 500, try form-urlencoded as fallback
    if (response.status === 500) {
      console.log("[ResyAuth] JSON body returned 500, trying form-urlencoded...");
      const formBody = new URLSearchParams({ email, password });
      response = await resyFetch(`${RESY_API_BASE}/3/auth/password`, {
        method: "POST",
        headers: {
          Authorization: `ResyAPI api_key="${RESY_API_KEY}"`,
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
          Origin: "https://resy.com",
          Referer: "https://resy.com/",
        },
        body: formBody.toString(),
      });
    }

    // If still 500, try the legacy API key
    if (response.status === 500) {
      console.log("[ResyAuth] Trying legacy API key...");
      response = await resyFetch(`${RESY_API_BASE}/3/auth/password`, {
        method: "POST",
        headers: {
          Authorization: 'ResyAPI api_key="youarewhereyoueat"',
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
          Origin: "https://resy.com",
          Referer: "https://resy.com/",
        },
        body: new URLSearchParams({ email, password }).toString(),
      });
    }

    if (!response.ok) {
      console.error(`[ResyAuth] Login failed: ${response.status}`);
      return { error: `Resy returned ${response.status}` };
    }

    const data = await response.json();
    console.log("[ResyAuth] Response keys:", Object.keys(data));

    // The token field varies between API versions
    const authToken = data.token ?? data.auth_token ?? data.Token;

    if (!authToken) {
      console.error("[ResyAuth] No auth token in response. Keys:", Object.keys(data));
      return null;
    }

    // Payment method ID can be in several places
    const paymentMethods = data.payment_method_id
      ?? data.payment_methods?.[0]?.id
      ?? data.PaymentMethodId
      ?? null;

    const result: ResyAuthTokens = {
      authToken,
      paymentMethodId: paymentMethods,
      firstName: data.first_name ?? data.FirstName ?? "",
      lastName: data.last_name ?? data.LastName ?? "",
      email: data.em_address ?? data.email ?? email,
      accountId: accountIdFrom(data.id ?? data.user_id, data.em_address ?? data.email ?? email),
    };

    return result;
  } catch (err) {
    console.error("[ResyAuth] Login error:", err);
    return null;
  }
}

// ─── Step 2: Get Slot Details (Book Token) ──────────────────────────────────

/**
 * Get the booking token for a specific slot.
 * This is required before calling /3/book.
 */
export async function getSlotDetails(
  authToken: string,
  configId: string,
  date: string,
  partySize: number,
): Promise<SlotDetails | SlotDetailsError> {
  const detailsStart = Date.now(); // #10: Booking attempt timing
  try {
    // Warm up Imperva cookies if needed (ensures WAF cookies are fresh)
    await warmUpImperva();

    // Resy /3/details requires application/json (415 error if form-encoded)
    const headers = buildAuthHeaders(authToken, true);
    headers["Content-Type"] = "application/json";

    const response = await resyFetch(`${RESY_API_BASE}/3/details`, {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
      headers,
      body: JSON.stringify({
        config_id: configId,
        day: date,
        party_size: partySize,
      }),
    });

    const detailsMs = Date.now() - detailsStart;

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      // Extract Resy error code from JSON body: {"message":"...", "code": 1026}
      let resyCode: number | null = null;
      try { resyCode = JSON.parse(text)?.code ?? null; } catch { /* ignore */ }
      const codeTag = resyCode !== null ? ` code=${resyCode}` : "";
      // 403/1026 = slot locked in checkout (race) or requires exclusive membership
      // 412 = slot already fully booked
      // 500 = Resy internal error (transient)
      const reason = response.status === 403 ? `slot locked/exclusive${codeTag}`
        : response.status === 412 ? `slot already booked${codeTag}`
        : response.status === 500 ? `Resy internal error${codeTag}`
        : `HTTP ${response.status}${codeTag}`;
      console.error(`[ResyBook] Details ${response.status} in ${detailsMs}ms (${reason}) — ${text.slice(0, 200)}`);
      return { error: reason } as SlotDetailsError;
    }

    const data = await response.json();
    const bookToken = data.book_token?.value;

    if (!bookToken) {
      console.error(`[ResyBook] No book_token in ${detailsMs}ms. Keys: ${Object.keys(data).join(",")}`);
      return { error: "No book_token in response" } as SlotDetailsError;
    }

    // #10: Log successful details fetch with timing
    console.log(`[ResyBook] Details OK in ${detailsMs}ms — ${date} party=${partySize}`);
    return {
      bookToken,
      cancellationPolicy: data.cancellation?.display?.policy ?? undefined,
      depositAmount: data.book_token?.deposit_amount ?? undefined,
    };
  } catch (err) {
    const detailsMs = Date.now() - detailsStart;
    console.error(`[ResyBook] Details EXCEPTION in ${detailsMs}ms: ${err instanceof Error ? err.message : String(err)}`);
    return { error: err instanceof Error ? err.message : "Details fetch error" } as SlotDetailsError;
  }
}

// ─── Step 3: Book the Reservation ───────────────────────────────────────────

/**
 * Book a reservation using the book token from getSlotDetails.
 */
export async function bookReservation(
  authToken: string,
  bookToken: string,
  paymentMethodId: number,
): Promise<BookingResult> {
  try {
    const body = new URLSearchParams({
      book_token: bookToken,
      struct_payment_method: JSON.stringify({ id: paymentMethodId }),
      source_id: "resy.com-venue-details",
    });

    const response = await resyFetch(`${RESY_API_BASE}/3/book`, {
      method: "POST",
      signal: AbortSignal.timeout(20_000),
      headers: buildAuthHeaders(authToken, true),
      body: body.toString(),
    });

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      let resyCode: number | null = null;
      let resyMsg = "";
      try {
        const parsed = JSON.parse(text);
        resyCode = parsed?.code ?? null;
        resyMsg = parsed?.message ?? "";
      } catch { /* ignore */ }
      const codeTag = resyCode !== null ? ` code=${resyCode}` : "";
      const statusLabel = response.status === 412 ? `slot already booked or token expired${codeTag}`
        : response.status === 403 ? `slot unavailable or requires membership${codeTag}`
        : response.status === 409 ? `booking conflict${codeTag}`
        : `HTTP ${response.status}${codeTag}`;
      const detail = resyMsg || text.slice(0, 150);
      console.error(`[ResyBook] Booking failed: ${response.status}${codeTag} — ${detail}`);
      return {
        success: false,
        error: `${statusLabel}${resyMsg ? `: ${resyMsg}` : ""}`.trim(),
        // A 5xx from /3/book does not tell us whether the booking was recorded.
        ...(response.status >= 500 ? { uncertain: true } : {}),
      };
    }

    const data = await response.json().catch(() => null);
    if (!data || (data.reservation_id == null && !data.resy_token)) {
      return { success: false, uncertain: true, error: "Resy returned 2xx without a reservation id" };
    }

    return {
      success: true,
      reservationId: data.reservation_id?.toString() ?? data.resy_token,
      resyToken: data.resy_token,
    };
  } catch (err) {
    // The request may or may not have been processed by Resy.
    console.error("[ResyBook] Booking error:", err instanceof Error ? err.message : err);
    return {
      success: false,
      uncertain: true,
      error: err instanceof Error ? err.message : "Unknown booking error",
    };
  }
}

// ─── Existing Reservations (Conflict Detection) ────────────────────────────

export interface ExistingReservation {
  reservationId: string;
  venue: string;
  venueId: number;
  date: string; // YYYY-MM-DD
  time: string; // HH:MM
  partySize: number;
}

/** Per-token cache of existing reservations (token hash → entry). */
const reservationCache = new Map<string, { reservations: ExistingReservation[]; fetchedAt: number }>();
const RESERVATION_CACHE_MS = 5 * 60 * 1000; // 5 minutes

/** Invalidate one account's reservation cache — call after a successful booking. */
export function invalidateReservationCache(authToken: string): void {
  reservationCache.delete(tokenKey(authToken));
}

export interface ReservationLookup {
  reservations: ExistingReservation[];
  /** false when Resy could not be reached and there is no cached copy either */
  known: boolean;
}

/** [date, time] in New York. A timestamp with a zone is converted; one without is already local. */
function localWhen(when: string): [string, string] {
  if (/[ T]\d{2}:\d{2}.*(Z|[+-]\d{2}:?\d{2})$/i.test(when)) {
    const instant = new Date(when.replace(" ", "T"));
    if (!Number.isNaN(instant.getTime())) return [nyDateString(instant), nyTimeString(instant)];
  }
  const m = when.match(/^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}))?/);
  return [m?.[1] ?? "", m?.[2] ?? ""];
}

/**
 * Parse Resy's /3/user/reservations payload (shape varies by API version).
 * Returns null when the payload is not a recognisable reservation list: an
 * unreadable answer must never be mistaken for "no reservations".
 */
export function parseReservations(data: unknown): ExistingReservation[] | null {
  const items: unknown = Array.isArray(data) ? data : (data as { reservations?: unknown } | null)?.reservations;
  if (!Array.isArray(items)) return null;
  const reservations: ExistingReservation[] = [];
  for (const raw of items as Array<Record<string, any>>) { // eslint-disable-line @typescript-eslint/no-explicit-any
    if (!raw || typeof raw !== "object") return null;
    const when = typeof raw.when === "string" ? raw.when : "";
    const [whenDate, whenTime] = localWhen(when);
    // `day` / `time_slot` are the restaurant's own wall-clock values; `when` may be UTC.
    const date = typeof raw.day === "string" && raw.day ? raw.day.slice(0, 10) : whenDate;
    const time = typeof raw.time_slot === "string" && raw.time_slot ? raw.time_slot.slice(0, 5) : whenTime;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null; // cannot place it on a day: do not pretend we understood
    const venueRaw = raw.venue?.id?.resy ?? raw.venue?.id ?? raw.venue_id ?? 0;
    reservations.push({
      reservationId: String(raw.reservation_id ?? raw.resy_token ?? ""),
      venue: typeof raw.venue?.name === "string" ? raw.venue.name : "",
      venueId: Number(venueRaw) || 0,
      date,
      time,
      partySize: Number(raw.num_seats) || 2,
    });
  }
  return reservations;
}

/**
 * Fetch the account's upcoming reservations from Resy.
 *
 * `known` is true only when this call (or a cache entry younger than five
 * minutes, unless `fresh` is set) actually has Resy's answer. On any failure it
 * is false, however recent the last good answer was: a booking may have been
 * made elsewhere since. Callers that book unattended must pass `fresh: true`
 * and refuse to book when `known` is false.
 */
export async function lookupExistingReservations(
  authToken: string,
  options: { fresh?: boolean } = {},
): Promise<ReservationLookup> {
  const key = tokenKey(authToken);
  const cached = reservationCache.get(key);
  if (!options.fresh && cached && Date.now() - cached.fetchedAt < RESERVATION_CACHE_MS) {
    return { reservations: cached.reservations, known: true };
  }

  try {
    const response = await resyFetch(`${RESY_API_BASE}/3/user/reservations`, {
      method: "GET",
      signal: AbortSignal.timeout(8_000),
      headers: {
        Authorization: `ResyAPI api_key="${RESY_API_KEY}"`,
        "X-Resy-Auth-Token": authToken,
        "X-Resy-Universal-Auth": authToken,
        Accept: "application/json",
        Origin: "https://resy.com",
        Referer: "https://resy.com/",
        ...cookieHeader(),
      },
    });

    if (!response.ok) {
      console.error(`[ResyBook] Failed to fetch reservations: ${response.status}`);
      return { reservations: cached?.reservations ?? [], known: false };
    }

    const reservations = parseReservations(await response.json().catch(() => undefined));
    if (reservations === null) {
      console.error("[ResyBook] Reservation list had an unrecognised shape");
      return { reservations: cached?.reservations ?? [], known: false };
    }
    boundedSet(reservationCache, key, { reservations, fetchedAt: Date.now() });
    return { reservations, known: true };
  } catch (err) {
    console.error("[ResyBook] Error fetching reservations:", err instanceof Error ? err.message : err);
    return { reservations: cached?.reservations ?? [], known: false };
  }
}

/**
 * Determine the meal period for a given time (HH:MM format).
 * - Breakfast: before 11:00
 * - Lunch: 11:00–15:59
 * - Dinner: 16:00+
 */
export function getMealPeriod(time: string): "breakfast" | "lunch" | "dinner" {
  const [h] = time.split(":").map(Number);
  if (h < 11) return "breakfast";
  if (h < 16) return "lunch";
  return "dinner";
}

/**
 * Find an existing reservation that conflicts with a proposed booking.
 * A conflict is: same date AND same meal period (breakfast/lunch/dinner).
 */
export function findMealConflict(
  existing: ExistingReservation[],
  date: string,
  time: string,
): ExistingReservation | null {
  if (!time) return null;
  const proposedMeal = getMealPeriod(time);
  for (const res of existing) {
    if (res.date !== date) continue;
    // A reservation whose time is unknown might be this meal: treat it as a conflict.
    if (!res.time || getMealPeriod(res.time) === proposedMeal) return res;
  }
  return null;
}

export function hasTimeConflict(
  existing: ExistingReservation[],
  date: string,
  time: string,
): boolean {
  return findMealConflict(existing, date, time) !== null;
}

/** Test helper: drop the per-token cache. */
export function _resetResyCaches(): void {
  reservationCache.clear();
}
