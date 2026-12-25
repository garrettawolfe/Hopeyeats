/**
 * Resy API client for checking reservation availability.
 *
 * Uses the unofficial Resy API at api.resy.com with anti-detection measures:
 * - Randomized request delays with jitter
 * - Rotating User-Agent strings
 * - Exponential backoff on rate limits (429)
 * - Request fingerprint randomization
 * - Sleep window awareness (reduced polling overnight)
 * - Per-request header variation
 */

import { resyFetch } from "@/lib/resyFetch";
import { nyForwardDates, nyHour } from "@/lib/nyTime";

const RESY_API_BASE = "https://api.resy.com";

/** Every outbound Resy request gets a hard timeout so one hung socket cannot stall a poll or a snipe. */
const REQUEST_TIMEOUT_MS = 10_000;
function timeoutSignal(ms: number = REQUEST_TIMEOUT_MS): AbortSignal {
  return AbortSignal.timeout(ms);
}

// The production API key embedded in Resy's frontend JS bundle.
const RESY_API_KEY = "VbWk7s3L4KiK5fzlO7JD3Q5EYolJI7n5";

// ─── Anti-Detection: Fingerprint Rotation (#1 Sec-CH-UA, #2 Accept-Language, #3 Referer) ─

// Each "persona" is a coherent set of UA + Sec-CH-UA + Accept-Language + Referer
// so headers don't contradict each other within a single request.
interface BrowserPersona {
  userAgent: string;
  secChUa: string;          // #1: Sec-CH-UA header (Chrome 90+ sends this)
  secChUaMobile: string;
  secChUaPlatform: string;
  acceptLanguage: string;   // #2: Rotated per-persona
}

const PERSONAS: BrowserPersona[] = [
  {
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    secChUa: '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
    secChUaMobile: "?0",
    secChUaPlatform: '"macOS"',
    acceptLanguage: "en-US,en;q=0.9",
  },
  {
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    secChUa: '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
    secChUaMobile: "?0",
    secChUaPlatform: '"Windows"',
    acceptLanguage: "en-US,en;q=0.9,es;q=0.8",
  },
  {
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
    secChUa: '"Google Chrome";v="130", "Chromium";v="130", "Not_A Brand";v="24"',
    secChUaMobile: "?0",
    secChUaPlatform: '"macOS"',
    acceptLanguage: "en,en-US;q=0.9",
  },
  {
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0",
    secChUa: '"Microsoft Edge";v="130", "Chromium";v="130", "Not_A Brand";v="24"',
    secChUaMobile: "?0",
    secChUaPlatform: '"Windows"',
    acceptLanguage: "en-US,en;q=0.9,fr;q=0.8",
  },
  {
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15",
    secChUa: "",  // Safari doesn't send Sec-CH-UA
    secChUaMobile: "",
    secChUaPlatform: "",
    acceptLanguage: "en-US,en;q=0.9",
  },
  {
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:134.0) Gecko/20100101 Firefox/134.0",
    secChUa: "",  // Firefox doesn't send Sec-CH-UA
    secChUaMobile: "",
    secChUaPlatform: "",
    acceptLanguage: "en-US,en;q=0.5",
  },
  {
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:134.0) Gecko/20100101 Firefox/134.0",
    secChUa: "",
    secChUaMobile: "",
    secChUaPlatform: "",
    acceptLanguage: "en-GB,en;q=0.8,en-US;q=0.6",
  },
  {
    userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    secChUa: '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
    secChUaMobile: "?0",
    secChUaPlatform: '"Linux"',
    acceptLanguage: "en-US,en;q=0.9",
  },
];

// #3: Referer rotation — real users arrive from different pages
const REFERERS = [
  "https://resy.com/",
  "https://resy.com/cities/ny",
  "https://resy.com/cities/ny/find",
  "https://resy.com/cities/mia",
  "https://www.google.com/",
];

// Pick a persona per poll cycle (consistent within a poll, varies between polls)
let currentPersona: BrowserPersona = PERSONAS[0];

function rotatePersona(): void {
  currentPersona = PERSONAS[Math.floor(Math.random() * PERSONAS.length)];
}

function randomReferer(): string {
  return REFERERS[Math.floor(Math.random() * REFERERS.length)];
}

// ─── Cookie Jar (Imperva WAF) ──────────────────────────────────────────────
// Imperva/Incapsula sets cookies (visid_incap, nlbi, incap_ses) on first request.
// Subsequent requests MUST include these cookies or get blocked with 500.

const cookieJar: Map<string, string> = new Map();

// Expiry time (ms since epoch) per cookie name; undefined = session cookie
const cookieExpiry: Map<string, number> = new Map();

/** Extract set-cookie headers and store them with expiry. */
function captureResponseCookies(response: Response): void {
  const setCookies = response.headers.getSetCookie?.() ?? [];
  const raws = setCookies.length > 0
    ? setCookies
    : (response.headers.get("set-cookie") ?? "").split(/,(?=[^ ])/).filter(Boolean);

  for (const raw of raws) {
    const parts = raw.split(";");
    const nameValue = parts[0].trim();
    const eqIdx = nameValue.indexOf("=");
    if (eqIdx <= 0) continue;
    const name = nameValue.substring(0, eqIdx).trim();
    const value = nameValue.substring(eqIdx + 1).trim();
    cookieJar.set(name, value);

    // Parse Max-Age for expiry tracking (Imperva uses Max-Age, not Expires)
    const maxAgePart = parts.find(p => p.trim().toLowerCase().startsWith("max-age="));
    if (maxAgePart) {
      const seconds = parseInt(maxAgePart.split("=")[1]);
      if (!isNaN(seconds) && seconds > 0) {
        cookieExpiry.set(name, Date.now() + seconds * 1000);
      }
    }
  }
}

/** Remove cookies that have passed their Max-Age. Returns count removed. */
export function pruneExpiredCookies(): number {
  const now = Date.now();
  let removed = 0;
  for (const [name, expiresAt] of cookieExpiry) {
    if (now >= expiresAt) {
      cookieJar.delete(name);
      cookieExpiry.delete(name);
      removed++;
    }
  }
  return removed;
}

/** True if any Imperva cookies will expire within the next `withinMs` milliseconds. */
export function cookiesExpiringSoon(withinMs: number = 30_000): boolean {
  const threshold = Date.now() + withinMs;
  for (const [name, expiresAt] of cookieExpiry) {
    if (cookieJar.has(name) && expiresAt <= threshold) return true;
  }
  return false;
}

/** Build Cookie header string from stored cookies. */
export function getCookieHeader(): string | null {
  if (cookieJar.size === 0) return null;
  return Array.from(cookieJar.entries())
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
}

// ─── Anti-Detection: Rate Limit Tracking ─────────────────────────────────────

interface RateLimitState {
  consecutiveErrors: number;
  backoffUntil: number;
  totalRequests: number;
  total429s: number;
  lastRequestAt: number;
  pollRequestCount: number; // resets each poll for diagnostic logging
  pollFirst200: boolean; // track if we've seen any 200 this poll
  pollFirst500Body: string | null; // store first 500 body this poll
  pollStatusCounts: Record<number, number>; // count of each HTTP status
  pollErrors: number; // count of fetch exceptions (network errors)
}

const rateLimitState: RateLimitState = {
  consecutiveErrors: 0,
  backoffUntil: 0,
  totalRequests: 0,
  total429s: 0,
  lastRequestAt: 0,
  pollRequestCount: 0,
  pollFirst200: false,
  pollFirst500Body: null,
  pollStatusCounts: {},
  pollErrors: 0,
};

function isBackedOff(): boolean {
  return Date.now() < rateLimitState.backoffUntil;
}

function calculateBackoff(): number {
  const base = 60_000;
  const exp = Math.min(rateLimitState.consecutiveErrors, 5);
  const delay = base * Math.pow(2, exp);
  return delay + Math.random() * delay * 0.3;
}

export function getRateLimitStats() {
  return {
    ...rateLimitState,
    isBackedOff: isBackedOff(),
    backoffRemaining: Math.max(0, rateLimitState.backoffUntil - Date.now()),
  };
}

/** Reset consecutive errors at the start of each poll. */
export function resetConsecutiveErrors(): void {
  rateLimitState.consecutiveErrors = 0;
}

/** Reset per-poll diagnostics at the start of each poll cycle. */
export function resetPollDiagnostics(): void {
  rateLimitState.pollRequestCount = 0;
  rateLimitState.pollFirst200 = false;
  rateLimitState.pollFirst500Body = null;
  rateLimitState.pollStatusCounts = {};
  rateLimitState.pollErrors = 0;
}

/** Get poll diagnostic summary for logging. */
export function getPollDiagnostics(): string {
  const statuses = Object.entries(rateLimitState.pollStatusCounts)
    .map(([code, count]) => `${code}:${count}`)
    .join(",");
  const cookieNames = Array.from(cookieJar.keys()).join(",");
  return `reqs=${rateLimitState.pollRequestCount}, statuses={${statuses}}, fetchErrors=${rateLimitState.pollErrors}, cookies=[${cookieNames}]`;
}

// ─── Imperva Warm-Up ──────────────────────────────────────────────────────────
// Fetch resy.com homepage to acquire fresh Imperva cookies before API calls.
// This helps bypass IP-reputation based blocks on datacenter IPs.

let lastWarmUpAt = 0;
const WARMUP_COOLDOWN_MS = 60_000; // Don't re-warm more than once per 60s
let lastPollHadSuccess = false; // Track if last poll had any 200s
let consecutiveWarmUpFailures = 0; // Track when re-warming is futile (IP blocked)

/** Called by monitor route to signal that the last poll had successful API calls. */
export function markPollSuccess(had200s: boolean): void {
  lastPollHadSuccess = had200s;
  if (had200s) {
    consecutiveWarmUpFailures = 0;
  } else {
    consecutiveWarmUpFailures++;
  }
}

/** #5: Check if cookie jar has the required Imperva cookies for API access. */
export function hasValidCookies(): boolean {
  const names = Array.from(cookieJar.keys());
  const hasVisid = names.some(n => n.startsWith("visid_incap_"));
  const hasNlbi = names.some(n => n.startsWith("nlbi_"));
  return hasVisid && hasNlbi;
}

export async function warmUpImperva(): Promise<void> {
  const now = Date.now();

  // CRITICAL: Don't re-warm if cookies are working.
  // Re-warming clears the cookie jar, and new cookies often don't work.
  if (hasValidCookies()) {
    if (lastPollHadSuccess) {
      // Cookies worked last poll — keep them, don't touch
      return;
    }
    // After 3+ consecutive failures, re-warming is futile — IP is blocked.
    // Only re-warm every 60s to avoid wasting requests.
    if (consecutiveWarmUpFailures >= 3 && now - lastWarmUpAt < WARMUP_COOLDOWN_MS) {
      return;
    }
    if (now - lastWarmUpAt < 5_000) {
      return; // Don't re-warm within 5s of last warm-up
    }
    console.log(`[Resy] Warm-up triggered: cookies exist but last poll was all 500s — force refresh (fail streak: ${consecutiveWarmUpFailures})`);
  } else if (now - lastWarmUpAt < 10_000) {
    // Just warmed up <10s ago and still no valid cookies — don't spam
    return;
  }

  // Clear stale cookies — mixing cookies from different Imperva sessions causes 500s
  cookieJar.clear();

  // Rotate browser persona for this poll cycle (#1/#2/#3 attribution)
  rotatePersona();
  const persona = currentPersona;

  const commonHeaders: Record<string, string> = {
    "User-Agent": persona.userAgent,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": persona.acceptLanguage,
    "Accept-Encoding": "gzip, deflate, br",
    "Cache-Control": "no-cache",
    "Sec-Fetch-Dest": "document",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Site": "none",
    "Sec-Fetch-User": "?1",
    "Upgrade-Insecure-Requests": "1",
  };
  // Add Sec-CH-UA for Chrome/Edge personas
  if (persona.secChUa) {
    commonHeaders["Sec-CH-UA"] = persona.secChUa;
    commonHeaders["Sec-CH-UA-Mobile"] = persona.secChUaMobile;
    commonHeaders["Sec-CH-UA-Platform"] = persona.secChUaPlatform;
  }

  try {
    // Step 1: Hit resy.com to get Imperva cookies for the main domain
    const r1 = await resyFetch("https://resy.com", {
      method: "GET",
      headers: commonHeaders,
      redirect: "follow",
      signal: timeoutSignal(),
    });
    captureResponseCookies(r1);

    // Step 2: Hit api.resy.com to get Imperva cookies for the API domain
    // (may use a different Imperva site ID)
    const cookiesSoFar = getCookieHeader();
    const r2 = await resyFetch("https://api.resy.com/3/venue?url_slug=lartusi-ny&location=new-york-ny", {
      signal: timeoutSignal(),
      method: "GET",
      headers: {
        ...commonHeaders,
        Authorization: `ResyAPI api_key="${RESY_API_KEY}"`,
        Accept: "application/json",
        Origin: "https://resy.com",
        Referer: "https://resy.com/",
        "Sec-Fetch-Dest": "empty",
        "Sec-Fetch-Mode": "cors",
        "Sec-Fetch-Site": "same-site",
        ...(cookiesSoFar ? { Cookie: cookiesSoFar } : {}),
      },
    });
    captureResponseCookies(r2);

    lastWarmUpAt = now;

    // #11: Validate warm-up cookies — log what we got and whether it's sufficient
    const cookieNames = Array.from(cookieJar.keys()).join(", ");
    const valid = hasValidCookies();
    console.log(`[Resy] Warm-up resy=${r1.status} api=${r2.status} valid=${valid} persona=${persona.userAgent.includes("Chrome") ? "Chrome" : persona.userAgent.includes("Firefox") ? "Firefox" : persona.userAgent.includes("Safari") ? "Safari" : "Edge"} cookies=[${cookieNames}]`);
    if (!valid) {
      console.warn(`[Resy] Warm-up INCOMPLETE — missing required Imperva cookies (need visid_incap + nlbi). Got: [${cookieNames}]`);
    }
  } catch (err) {
    // Even if warm-up partially fails, keep whatever cookies we got
    lastWarmUpAt = now;
    const cookieNames = Array.from(cookieJar.keys()).join(", ");
    console.warn(`[Resy] Warm-up FAILED: ${err instanceof Error ? err.message : String(err)} — cookies so far: [${cookieNames}]`);
  }
}

/**
 * Visit a specific Resy venue page to establish a more legitimate WAF session.
 * Call this before posting notify for that venue — mimics user browsing to the page.
 */
export async function warmUpVenue(venueUrl: string): Promise<void> {
  const persona = currentPersona;
  try {
    // 1. Hit the restaurant's actual resy.com HTML page
    const r1 = await resyFetch(venueUrl, {
      method: "GET",
      headers: {
        "User-Agent": persona.userAgent,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": persona.acceptLanguage,
        "Accept-Encoding": "gzip, deflate, br",
        "Sec-Fetch-Dest": "document",
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Site": "none",
        Referer: "https://www.google.com/",
        ...(getCookieHeader() ? { Cookie: getCookieHeader()! } : {}),
      },
      redirect: "follow",
      signal: timeoutSignal(),
    });
    captureResponseCookies(r1);

    // 2. Hit the API venue endpoint with the page URL as Referer
    const venueRef = parseResyVenueUrl(venueUrl);
    if (!venueRef) return;
    const r2 = await resyFetch(`https://api.resy.com/3/venue?url_slug=${encodeURIComponent(venueRef.slug)}&location=${encodeURIComponent(venueRef.city)}`, {
      method: "GET",
      signal: timeoutSignal(),
      headers: {
        ...buildHeaders(),
        Referer: venueUrl,
        "Sec-Fetch-Dest": "empty",
        "Sec-Fetch-Mode": "cors",
        "Sec-Fetch-Site": "same-site",
      },
    });
    captureResponseCookies(r2);
  } catch {
    // Best-effort — don't throw
  }
}


export function exportCookies(): Record<string, string> {
  return Object.fromEntries(cookieJar.entries());
}

/**
 * Import cookies from the pre-warm Redis cache and mark them as trusted.
 * Calling this before warmUpImperva() prevents the warmup from discarding them.
 */
export function importCookiesFromPrewarm(cookies: Record<string, string>): void {
  cookieJar.clear();
  for (const [name, value] of Object.entries(cookies)) {
    cookieJar.set(name, value);
  }
  // Tell warmUpImperva() these cookies are known-good — skip re-warming
  lastPollHadSuccess = true;
  lastWarmUpAt = Date.now();
  const names = Object.keys(cookies).join(", ");
  console.log(`[Resy] Loaded ${Object.keys(cookies).length} cookies from pre-warm cache: [${names}]`);
}

// ─── Core Types ──────────────────────────────────────────────────────────────

export interface ResySlot {
  date: {
    start: string;
    end: string;
  };
  config: {
    id: number;
    token: string;
    type: string;
    is_visible?: boolean;
  };
  // exclusive.id != 0 means Crown/GDA/invite-only — not publicly bookable
  exclusive?: {
    id: number;
  };
  size: {
    min: number;
    max: number;
  };
  payment?: {
    cancellation_fee?: number;
    deposit_fee?: number;
  };
}

export interface ResyVenueResult {
  venue: {
    id: {
      resy: number;
    };
    name: string;
  };
  slots: ResySlot[];
}

export interface ResyFindResponse {
  results: {
    venues: ResyVenueResult[];
  };
}

export interface AvailabilitySlot {
  id: string;
  venueId: number;
  venueName: string;
  date: string;
  time: string;
  dateTime: string;
  tableType: string;
  minParty: number;
  maxParty: number;
  configToken: string;
  resyUrl: string;
  // Multi-platform fields
  platform?: "resy" | "opentable" | "sevenrooms" | "doordash";
  restaurantId?: string;
  openTableRid?: number | null;
  openTableSlug?: string | null;
  sevenRoomsVenueId?: string;
}

// ─── Headers ─────────────────────────────────────────────────────────────────

export function buildHeaders(authToken?: string): Record<string, string> {
  const persona = currentPersona;
  const referer = randomReferer(); // #3: Varied referer

  const headers: Record<string, string> = {
    Authorization: `ResyAPI api_key="${RESY_API_KEY}"`,
    Accept: "application/json, text/plain, */*",
    "Accept-Language": persona.acceptLanguage,  // #2: Rotated per-persona
    "Cache-Control": "no-cache",
    Origin: "https://resy.com",
    Referer: referer,
    "User-Agent": persona.userAgent,
  };

  // #1: Sec-CH-UA headers (Chrome/Edge only — Safari/Firefox don't send them)
  if (persona.secChUa) {
    headers["Sec-CH-UA"] = persona.secChUa;
    headers["Sec-CH-UA-Mobile"] = persona.secChUaMobile;
    headers["Sec-CH-UA-Platform"] = persona.secChUaPlatform;
  }

  if (authToken) {
    headers["X-Resy-Auth-Token"] = authToken;
    headers["X-Resy-Universal-Auth"] = authToken;
  }

  headers["Accept-Encoding"] = "gzip, deflate, br";
  headers["Sec-Fetch-Dest"] = "empty";
  headers["Sec-Fetch-Mode"] = "cors";
  headers["Sec-Fetch-Site"] = "same-site";
  headers["X-Origin"] = "https://resy.com";

  // Include Imperva WAF cookies if we have them
  const cookies = getCookieHeader();
  if (cookies) {
    headers["Cookie"] = cookies;
  }

  return headers;
}

// ─── API Methods ─────────────────────────────────────────────────────────────

/**
 * Why an availability check produced no data. "No slots" is NOT one of these:
 * a successful check with zero slots is `{ ok: true }` with an empty list.
 */
export type CheckFailure =
  | "blocked"          // WAF / bot protection refused the request (403, or 5xx with no API body)
  | "rate_limited"     // 429, or we are inside our own backoff window
  | "venue_not_found"  // Resy answered but does not know this venue id
  | "error";           // network error, timeout, unexpected status

export type FindResult =
  | { ok: true; data: ResyFindResponse }
  | { ok: false; reason: CheckFailure; status?: number };

/** Split https://resy.com/cities/<city>/venues/<slug> into its parts. */
export function parseResyVenueUrl(url: string): { city: string; slug: string } | null {
  const m = url.match(/\/cities\/([^/]+)\/venues\/([^/?#]+)/);
  return m ? { city: m[1], slug: m[2] } : null;
}

/**
 * Fetch available reservation slots for a venue on a given date, saying
 * explicitly whether the check worked. Never sleeps through a backoff window:
 * callers get "rate_limited" immediately and decide what to do.
 */
export async function findAvailabilityDetailed(
  venueId: number,
  date: string,
  partySize: number = 2,
  authToken?: string,
  venueName?: string,
  options: { minGapMs?: number; /** time-critical callers (a snipe) are not held back by the shared polling backoff */ ignoreBackoff?: boolean } = {},
): Promise<FindResult> {
  if (!options.ignoreBackoff && isBackedOff()) {
    return { ok: false, reason: "rate_limited" };
  }

  // Space requests out a little so a poll does not arrive as one burst.
  const timeSinceLast = Date.now() - rateLimitState.lastRequestAt;
  const r = (Math.random() + Math.random() + Math.random()) / 3;
  const minGap = options.minGapMs ?? 150 + r * 650;
  if (timeSinceLast < minGap) {
    await new Promise((resolve) => setTimeout(resolve, minGap - timeSinceLast));
  }

  const url = `${RESY_API_BASE}/4/find`;
  const body = JSON.stringify({
    venue_id: venueId,
    day: date,
    party_size: partySize,
    lat: 0,
    long: 0,
  });

  rateLimitState.lastRequestAt = Date.now();
  rateLimitState.totalRequests++;
  rateLimitState.pollRequestCount++;

  const headers = buildHeaders(authToken);
  headers["Content-Type"] = "application/json";

  let response: Response;
  try {
    response = await resyFetch(url, {
      method: "POST",
      headers,
      body,
      signal: timeoutSignal(),
    });
  } catch (err) {
    rateLimitState.pollErrors++;
    if (rateLimitState.pollErrors <= 3) {
      console.error(`[Resy] Fetch exception venue=${venueId} date=${date}: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { ok: false, reason: "error" };
  }

  // Capture Imperva cookies from every response
  captureResponseCookies(response);

  // Track status codes
  rateLimitState.pollStatusCounts[response.status] = (rateLimitState.pollStatusCounts[response.status] ?? 0) + 1;

  const venueLabel = venueName ? `${venueId} (${venueName})` : String(venueId);

  if (response.status === 429) {
    rateLimitState.total429s++;
    if (!options.ignoreBackoff) {
      rateLimitState.consecutiveErrors++;
      const backoff = calculateBackoff();
      rateLimitState.backoffUntil = Date.now() + backoff;
      console.warn(`[Resy] 429 — backing off ${Math.round(backoff / 1000)}s`);
    }
    return { ok: false, reason: "rate_limited", status: 429 };
  }

  if (!response.ok) {
    rateLimitState.consecutiveErrors++;
    const text = await response.text().catch(() => "");
    if (rateLimitState.pollFirst500Body === null) {
      rateLimitState.pollFirst500Body = text.slice(0, 300);
      console.log(`[Resy] /4/find ${response.status} venue=${venueLabel} date=${date}: ${text ? text.slice(0, 200) : "empty body"}`);
    }
    // Resy's own API errors are JSON. A 403, or a 5xx without a JSON body, is
    // the WAF in front of it.
    const looksLikeApiJson = text.trim().startsWith("{");
    const blocked = response.status === 403 || (response.status >= 500 && !looksLikeApiJson);
    return { ok: false, reason: blocked ? "blocked" : "error", status: response.status };
  }

  let data: ResyFindResponse;
  try {
    data = (await response.json()) as ResyFindResponse;
  } catch {
    return { ok: false, reason: "error", status: response.status };
  }

  rateLimitState.consecutiveErrors = 0;
  rateLimitState.pollFirst200 = true;

  // A known venue comes back as one entry (possibly with zero slots). An empty
  // venue list means Resy does not recognise the id: that is a data problem,
  // not "fully booked".
  if (!Array.isArray(data.results?.venues) || data.results.venues.length === 0) {
    return { ok: false, reason: "venue_not_found", status: 200 };
  }
  return { ok: true, data };
}

/** Back-compat wrapper: data on success, null on any failure. Prefer the detailed form. */
export async function findAvailability(
  venueId: number,
  date: string,
  partySize: number = 2,
  authToken?: string,
  venueName?: string,
): Promise<ResyFindResponse | null> {
  const result = await findAvailabilityDetailed(venueId, date, partySize, authToken, venueName);
  return result.ok ? result.data : null;
}

/**
 * Resolve a Resy venue page URL to its numeric venue ID via the Resy API.
 */
export async function resolveVenueId(venueUrl: string): Promise<number | null> {
  const ref = parseResyVenueUrl(venueUrl);
  if (!ref || isBackedOff()) return null;

  const params = new URLSearchParams({ url_slug: ref.slug, location: ref.city });
  rateLimitState.lastRequestAt = Date.now();
  rateLimitState.totalRequests++;

  try {
    const response = await resyFetch(`${RESY_API_BASE}/3/venue?${params}`, {
      method: "GET",
      headers: buildHeaders(),
      signal: timeoutSignal(),
    });
    if (!response.ok) {
      console.log(`[Resy] /3/venue ${response.status} for ${ref.slug}`);
      return null;
    }
    const data = await response.json();
    return typeof data?.id?.resy === "number" ? data.id.resy : null;
  } catch {
    return null;
  }
}

// ─── Slot Parsing ────────────────────────────────────────────────────────────

/**
 * Parse raw Resy API response into normalized AvailabilitySlot objects.
 * resyUrl now includes the correct party size and time for deep-linking.
 */
export function parseSlots(
  response: ResyFindResponse,
  venueId: number,
  venueName: string,
  resyBaseUrl: string,
  partySize: number = 2,
): AvailabilitySlot[] {
  const venues = response.results?.venues ?? [];
  if (venues.length === 0) return [];

  const venue = venues[0];
  const rawSlots = venue.slots ?? [];

  // Filter only Crown/GDA exclusive slots (exclusive.id !== 0)
  // is_visible===false does NOT mean Crown — it can mean the slot is simply not yet open for booking
  const slots = rawSlots.filter((slot) => {
    const isExclusive = (slot.exclusive?.id ?? 0) !== 0;
    return !isExclusive;
  });
  const crownCount = rawSlots.length - slots.length;
  if (crownCount > 0) {
    console.log(`[Resy] ${venueName}: skipping ${crownCount} Crown/exclusive slot(s), ${slots.length} public slot(s) remain`);
  }

  return slots.map((slot) => {
    const dateTime = slot.date?.start ?? "";
    const [datePart, timePart] = dateTime.split(" ");
    const time = timePart ? timePart.substring(0, 5) : "";
    const tableType = slot.config?.type ?? "Unknown";

    return {
      id: `${venueId}-${datePart}-${time}-${tableType}`,
      venueId,
      venueName,
      date: datePart,
      time,
      dateTime,
      tableType,
      minParty: slot.size?.min ?? 1,
      maxParty: slot.size?.max ?? 2,
      configToken: slot.config?.token ?? "",
      resyUrl: `${resyBaseUrl}?date=${datePart}&seats=${partySize}`,
    };
  });
}

// ─── Venue Calendar ──────────────────────────────────────────────────────────

export type CalendarResult =
  | {
      ok: true;
      /** dates Resy reports as having bookable reservation inventory */
      availableDates: string[];
      /** every date in the venue's currently open booking window */
      scheduledDates: string[];
      /** last date Resy currently lets anyone book (end of the advance window) */
      lastCalendarDay: string | null;
    }
  | { ok: false; reason: CheckFailure; status?: number };

/**
 * One request that says, for a whole date range, which days have any
 * reservation inventory for a party size. Lets a poll cover a venue's entire
 * booking window and then look closely only at days that are not sold out.
 */
export async function fetchVenueCalendar(
  venueId: number,
  startDate: string,
  endDate: string,
  partySize: number,
  authToken?: string,
): Promise<CalendarResult> {
  if (isBackedOff()) return { ok: false, reason: "rate_limited" };

  const params = new URLSearchParams({
    venue_id: String(venueId),
    num_seats: String(partySize),
    start_date: startDate,
    end_date: endDate,
  });
  rateLimitState.lastRequestAt = Date.now();
  rateLimitState.totalRequests++;
  rateLimitState.pollRequestCount++;

  let response: Response;
  try {
    response = await resyFetch(`${RESY_API_BASE}/4/venue/calendar?${params}`, {
      method: "GET",
      headers: buildHeaders(authToken),
      signal: timeoutSignal(),
    });
  } catch {
    rateLimitState.pollErrors++;
    return { ok: false, reason: "error" };
  }
  captureResponseCookies(response);
  rateLimitState.pollStatusCounts[response.status] = (rateLimitState.pollStatusCounts[response.status] ?? 0) + 1;

  if (response.status === 429) {
    rateLimitState.total429s++;
    rateLimitState.consecutiveErrors++;
    rateLimitState.backoffUntil = Date.now() + calculateBackoff();
    return { ok: false, reason: "rate_limited", status: 429 };
  }
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    const looksLikeApiJson = text.trim().startsWith("{");
    const blocked = response.status === 403 || (response.status >= 500 && !looksLikeApiJson);
    return { ok: false, reason: blocked ? "blocked" : "error", status: response.status };
  }

  let data: { scheduled?: Array<{ date: string; inventory?: { reservation?: string } }>; last_calendar_day?: string | null };
  try {
    data = await response.json();
  } catch {
    return { ok: false, reason: "error", status: response.status };
  }
  rateLimitState.pollFirst200 = true;
  const scheduled = Array.isArray(data.scheduled) ? data.scheduled : [];
  if (scheduled.length === 0 && !data.last_calendar_day) {
    // Resy answers an unknown / inactive venue id with an empty calendar.
    return { ok: false, reason: "venue_not_found", status: 200 };
  }
  return {
    ok: true,
    availableDates: scheduled.filter((d) => d.inventory?.reservation === "available").map((d) => d.date),
    scheduledDates: scheduled.map((d) => d.date),
    lastCalendarDay: data.last_calendar_day ?? null,
  };
}

// ─── Venue Availability Check ────────────────────────────────────────────────

export interface VenueCheck {
  slots: AvailabilitySlot[];
  /**
   * ok      — every date was checked; `slots` is the full answer (may be empty)
   * partial — some dates failed; `slots` is incomplete
   * failed  — nothing could be checked; `slots` is empty and means NOTHING
   */
  status: "ok" | "partial" | "failed";
  failure?: CheckFailure;
  datesChecked: number;
  datesFailed: number;
  /** dates whose slots in `slots` are complete and current */
  okDates: string[];
}

/**
 * Check availability for a venue across a list of dates (two at a time).
 * Reports whether the check actually succeeded, so callers never mistake a
 * blocked request for "no availability".
 */
export async function checkVenueAvailability(
  venueId: number,
  venueName: string,
  resyBaseUrl: string,
  dates: string[],
  partySize: number = 2,
  authToken?: string,
  maxDates: number = 3,
): Promise<VenueCheck> {
  const datesToCheck = dates.slice(0, Math.min(dates.length, maxDates));
  if (datesToCheck.length === 0) {
    return { slots: [], status: "ok", datesChecked: 0, datesFailed: 0, okDates: [] };
  }

  const venueStart = Date.now();
  const allSlots: AvailabilitySlot[] = [];
  let failed = 0;
  let checked = 0;
  let failure: CheckFailure | undefined;
  const okDates: string[] = [];

  for (let i = 0; i < datesToCheck.length; i += 2) {
    const batch = datesToCheck.slice(i, i + 2);
    const results = await Promise.all(
      batch.map((date) =>
        findAvailabilityDetailed(venueId, date, partySize, authToken, venueName).catch(
          (): FindResult => ({ ok: false, reason: "error" }),
        ),
      ),
    );

    results.forEach((result, idx) => {
      checked++;
      if (result.ok) {
        okDates.push(batch[idx]);
        // Keep only slots for the date that was asked about.
        allSlots.push(...parseSlots(result.data, venueId, venueName, resyBaseUrl, partySize).filter((s) => s.date === batch[idx]));
      } else {
        failed++;
        failure = failure ?? result.reason;
      }
    });

    // No point hammering a venue id Resy does not know, or pushing through a block.
    if (failure === "venue_not_found" || failure === "rate_limited" || (failure === "blocked" && failed === checked)) {
      failed += datesToCheck.length - checked;
      checked = datesToCheck.length;
      break;
    }

    if (i + 2 < datesToCheck.length) {
      const r = (Math.random() + Math.random() + Math.random()) / 3;
      await new Promise((resolve) => setTimeout(resolve, 150 + r * 450));
    }
  }

  const venueMs = Date.now() - venueStart;
  if (allSlots.length > 0 || venueMs > 2000) {
    console.log(`[Resy] ${venueName}: ${allSlots.length} slots in ${(venueMs / 1000).toFixed(1)}s (${datesToCheck.length} dates, ${failed} failed)`);
  }

  const status = failed === 0 ? "ok" : failed >= datesToCheck.length ? "failed" : "partial";
  return {
    slots: allSlots,
    status,
    ...(failure ? { failure } : {}),
    datesChecked: datesToCheck.length,
    datesFailed: failed,
    okDates,
  };
}

// ─── Date Helpers (New York time) ────────────────────────────────────────────

/** The next `daysAhead` dates starting today, as New York calendar dates. */
export function getForwardDates(daysAhead: number, now: Date = new Date()): string[] {
  return nyForwardDates(daysAhead, now);
}

export function isQuietHours(now: Date = new Date()): boolean {
  const hour = nyHour(now);
  return hour >= 2 && hour < 7;
}

export function getRecommendedInterval(now: Date = new Date()): number {
  const hour = nyHour(now);
  if (hour >= 8 && hour < 10) return 30;
  if (hour >= 10 || hour < 1) return 60;
  return 300;
}
