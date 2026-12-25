/**
 * Resy drop-time Worker (Cloudflare).
 *
 * Every minute a cron trigger checks whether any configured restaurant's
 * booking window is opening right now (New York time). If so it polls Resy for
 * that restaurant's newly released date and books ONE table inside the user's
 * time window for that weekday.
 *
 * It refuses to act rather than guess:
 *  - no RELAY_SECRET set            → every HTTP endpoint answers 503
 *  - unknown drop time / advance    → restaurant is skipped (never "10:00 / 28 days")
 *  - no time window for that day    → nothing is booked (never "first slot")
 *  - reservations cannot be read    → nothing is booked (cannot rule out a double booking)
 *  - a booking's outcome is unclear → stop, mark the date, tell the user to check Resy
 *
 * Endpoints (all require the X-API-Key header to equal the RELAY_SECRET secret):
 *   POST /config  — store auth token + preferences + restaurant list
 *   GET  /status  — configuration summary and recent log (no secrets, no ntfy topic)
 *   POST /fetch   — make one request to Resy for the app and pass the answer back
 *
 * Setup: see README.md. The Worker entry point is worker.js; this file holds
 * the handlers so tests can import them.
 */

import {
  DROP_WINDOW_MINUTES,
  addDays,
  bookingConflict,
  dropDate,
  inDropWindow,
  nyMinutes,
  parseReservations,
  planPolling,
  rankSlotsInWindow,
  safeEqual,
  validateRestaurant,
  windowForDate,
} from "./lib.js";

const RESY_API_BASE = "https://api.resy.com";
// Public key embedded in Resy's own web app.
const RESY_API_KEY = "VbWk7s3L4KiK5fzlO7JD3Q5EYolJI7n5";
const SNIPE_DURATION_MS = 25000;
const DEFAULT_SUBREQUEST_BUDGET = 45; // Workers Free allows 50 subrequests per invocation

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Every Resy call has a hard timeout so one slow response cannot push a tick into the next minute. */
const FETCH_TIMEOUT_MS = 6000;
const timeout = () => AbortSignal.timeout(FETCH_TIMEOUT_MS);

// ─── Resy API ─────────────────────────────────────────────────────────────────

function resyHeaders(authToken, { booking = false, json = false } = {}) {
  const origin = booking ? "https://widgets.resy.com" : "https://resy.com";
  return {
    Authorization: `ResyAPI api_key="${RESY_API_KEY}"`,
    "X-Resy-Auth-Token": authToken,
    "X-Resy-Universal-Auth": authToken,
    Accept: "application/json",
    "Content-Type": json ? "application/json" : "application/x-www-form-urlencoded",
    Origin: origin,
    Referer: `${origin}/`,
    "X-Origin": origin,
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Accept-Language": "en-US,en;q=0.9",
    "Cache-Control": "no-cache",
  };
}

/** → { ok: true, slots } | { ok: false, status } */
async function findSlots(venueId, date, partySize, authToken) {
  try {
    const res = await fetch(`${RESY_API_BASE}/4/find`, {
      method: "POST",
      signal: timeout(),
      headers: resyHeaders(authToken, { json: true }),
      body: JSON.stringify({ venue_id: venueId, day: date, party_size: partySize, lat: 0, long: 0 }),
    });
    if (!res.ok) return { ok: false, status: res.status };
    const data = await res.json();
    const raw = data?.results?.venues?.[0]?.slots ?? [];
    const slots = raw
      // exclusive.id != 0 marks member-only inventory the account may not be able to book
      .filter((s) => (s.exclusive?.id ?? 0) === 0)
      .map((s) => ({
        configToken: s.config?.token,
        date: (s.date?.start ?? "").split(" ")[0],
        time: ((s.date?.start ?? "").split(" ")[1] ?? "").slice(0, 5),
      }))
      // Only ever consider slots for exactly the date we asked about.
      .filter((s) => s.configToken && s.time && s.date === date);
    return { ok: true, slots };
  } catch {
    return { ok: false, status: 0 };
  }
}

async function getBookToken(configToken, date, partySize, authToken) {
  try {
    // /3/details takes JSON (a form-encoded body is answered with 415).
    const res = await fetch(`${RESY_API_BASE}/3/details`, {
      method: "POST",
      signal: timeout(),
      headers: resyHeaders(authToken, { booking: true, json: true }),
      body: JSON.stringify({ config_id: configToken, day: date, party_size: partySize }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.book_token?.value ?? null;
  } catch {
    return null;
  }
}

/** → { outcome: "booked", id } | { outcome: "rejected", status } | { outcome: "unknown", status } */
async function bookSlot(bookToken, paymentMethodId, authToken) {
  try {
    const res = await fetch(`${RESY_API_BASE}/3/book`, {
      method: "POST",
      signal: AbortSignal.timeout(12000),
      headers: resyHeaders(authToken, { booking: true }),
      body: new URLSearchParams({
        book_token: bookToken,
        struct_payment_method: JSON.stringify({ id: paymentMethodId }),
        source_id: "resy.com-venue-details",
      }).toString(),
    });
    if (res.status >= 500) return { outcome: "unknown", status: res.status };
    if (!res.ok) return { outcome: "rejected", status: res.status };
    const data = await res.json().catch(() => null);
    const id = data?.resy_token ?? data?.reservation_id;
    return id ? { outcome: "booked", id: String(id) } : { outcome: "unknown", status: res.status };
  } catch {
    return { outcome: "unknown", status: 0 };
  }
}

/** → { known: true, reservations } | { known: false } */
async function fetchReservations(authToken) {
  try {
    const res = await fetch(`${RESY_API_BASE}/3/user/reservations`, { headers: resyHeaders(authToken), signal: timeout() });
    if (!res.ok) return { known: false, status: res.status };
    const reservations = parseReservations(await res.json());
    return reservations ? { known: true, reservations } : { known: false, status: res.status };
  } catch {
    return { known: false, status: 0 };
  }
}

// ─── Snipe ────────────────────────────────────────────────────────────────────

/**
 * Poll one restaurant's newly opened date and book at most one table.
 * `shared.taken` is the account's reservations plus anything booked by sibling
 * snipes in this same invocation; it is updated synchronously before the
 * booking request goes out so two snipes can never both take the same evening.
 */
async function snipe({ restaurant, targetDate, window, authToken, paymentMethodId, plan, shared, deadline }) {
  const base = { restaurantName: restaurant.name, venueId: restaurant.resyVenueId, date: targetDate, partySize: restaurant.partySize };
  let polls = 0, refused = 0, seen = 0, inWindow = 0;

  for (let i = 0; i < plan.pollsEach; i++) {
    // Hard wall-clock stop: this tick must be finished well before the next one starts.
    if (Date.now() >= deadline) break;
    // Keep enough budget in hand to finish a hold + booking once a table shows up.
    if (shared.budgetLeft < 4) break;
    shared.budgetLeft--;
    polls++;
    const found = await findSlots(restaurant.resyVenueId, targetDate, restaurant.partySize, authToken);
    if (!found.ok) {
      refused++;
    } else {
      seen += found.slots.length;
      const ranked = rankSlotsInWindow(found.slots, window);
      inWindow += ranked.length;

      for (const slot of ranked.slice(0, 2)) {
        const conflict = bookingConflict(shared.taken, restaurant.resyVenueId, targetDate, slot.time);
        if (conflict) return { ...base, success: false, polls, reason: `skipped — ${conflict}` };

        if (shared.budgetLeft < 3 || Date.now() >= deadline) break;
        shared.budgetLeft -= 2;
        // Hold the table and, at the same time, ask Resy again what the account
        // holds: another system (a scheduled snipe, the user) may have booked
        // since this tick started.
        const [bookToken, fresh] = await Promise.all([
          getBookToken(slot.configToken, targetDate, restaurant.partySize, authToken),
          fetchReservations(authToken),
        ]);
        if (!fresh.known) return { ...base, success: false, polls, reason: "existing reservations could not be re-read just before booking — nothing booked" };
        const elsewhere = bookingConflict(fresh.reservations, restaurant.resyVenueId, targetDate, slot.time);
        if (elsewhere) return { ...base, success: false, polls, reason: `skipped — ${elsewhere}` };
        if (!bookToken) continue;
        shared.budgetLeft--;

        // Check again and reserve the evening in memory in one synchronous step,
        // BEFORE the request leaves: a sibling snipe may have taken it while we
        // were waiting for the book token.
        const lateConflict = bookingConflict(shared.taken, restaurant.resyVenueId, targetDate, slot.time);
        if (lateConflict) return { ...base, success: false, polls, reason: `skipped — ${lateConflict}` };
        const hold = { venueId: restaurant.resyVenueId, date: targetDate, time: slot.time };
        shared.taken.push(hold);
        const result = await bookSlot(bookToken, paymentMethodId, authToken);

        if (result.outcome === "booked") {
          return { ...base, success: true, time: slot.time, polls };
        }
        if (result.outcome === "unknown") {
          // Leave the hold in place: we must assume it may have gone through.
          return { ...base, success: false, uncertain: true, time: slot.time, polls, reason: `booking request for ${slot.time} got no clear answer (HTTP ${result.status}) — check Resy` };
        }
        shared.taken.splice(shared.taken.indexOf(hold), 1); // definitely not booked
      }
    }
    if (i < plan.pollsEach - 1) await sleep(plan.intervalMs);
  }

  const reason = polls === 0
    ? "no subrequest budget left to poll"
    : refused === polls
    ? `every availability check was refused or failed (${refused}) — no tables were ever seen`
    : seen === 0
      ? `no tables appeared in ${polls} polls`
      : inWindow === 0
        ? `tables appeared but none inside your time window`
        : `matching tables appeared but were taken first`;
  return { ...base, success: false, polls, reason };
}

// ─── Notifications & log ──────────────────────────────────────────────────────

async function notify(ntfyTopic, result) {
  if (!ntfyTopic || !/^[A-Za-z0-9_-]{1,64}$/.test(ntfyTopic)) return;
  const title = result.success ? `Booked: ${result.restaurantName}` : result.uncertain ? `Check Resy: ${result.restaurantName}` : `No booking: ${result.restaurantName}`;
  const body = result.success
    ? `${result.date} at ${result.time} for ${result.partySize}`
    : `${result.date}: ${result.reason}`;
  try {
    await fetch(`https://ntfy.sh/${ntfyTopic}`, {
      method: "POST",
      headers: {
        Title: title.replace(/[^\x20-\x7e]/g, ""),
        Priority: result.success || result.uncertain ? "urgent" : "low",
        Tags: result.success ? "tada" : result.uncertain ? "warning" : "x",
      },
      body,
    });
  } catch { /* non-fatal */ }
}

async function appendLog(env, entries) {
  if (entries.length === 0) return;
  try {
    const raw = await env.RESY_KV.get("log");
    const log = raw ? JSON.parse(raw) : [];
    const ts = new Date().toISOString();
    await env.RESY_KV.put("log", JSON.stringify([...entries.map((e) => ({ ...e, ts })), ...log].slice(0, 50)));
  } catch { /* non-fatal */ }
}

// ─── Cron ─────────────────────────────────────────────────────────────────────

async function handleCron(env, now = new Date()) {
  const raw = await env.RESY_KV.get("config").catch(() => null);
  if (!raw) return;
  let config;
  try { config = JSON.parse(raw); } catch { return; }
  const { authToken, paymentMethodId, ntfyTopic, prefs, restaurants = [] } = config;
  if (!authToken || !paymentMethodId) return;

  const nowMinutes = nyMinutes(now);
  const due = [];
  const logEntries = [];

  for (const entry of restaurants) {
    const v = validateRestaurant(entry);
    if (!v.ok || !v.restaurant.enabled) continue;
    const restaurant = v.restaurant;
    if (!inDropWindow(nowMinutes, restaurant.dropMinutes)) continue;

    const targetDate = addDays(dropDate(now, restaurant.dropMinutes), restaurant.advanceDays);
    const doneKey = `done:${restaurant.resyVenueId}:${targetDate}`;
    if (await env.RESY_KV.get(doneKey).catch(() => null)) continue;
    // An unanswered booking request for this evening, at any restaurant, blocks the whole date.
    if (await env.RESY_KV.get(`hold:${targetDate}`).catch(() => null)) continue;

    const window = windowForDate(targetDate, prefs);
    if (!window) {
      // Not a day/time the user wants: record once, book nothing.
      await env.RESY_KV.put(doneKey, "skipped", { expirationTtl: 86400 * 3 }).catch(() => {});
      logEntries.push({ type: "skipped", restaurantName: restaurant.name, date: targetDate, reason: "not a preferred day, blacked out, or no time window set for that weekday" });
      continue;
    }
    // Best-effort guard against a slow earlier tick still working on this date.
    const runningKey = `running:${restaurant.resyVenueId}:${targetDate}`;
    if (await env.RESY_KV.get(runningKey).catch(() => null)) continue;
    due.push({ restaurant, targetDate, window, doneKey, runningKey });
  }

  if (due.length === 0) {
    await appendLog(env, logEntries);
    return;
  }

  // Source of truth for "do I already have this?" is Resy, not our own KV.
  const lookup = await fetchReservations(authToken);
  if (!lookup.known) {
    for (const d of due) {
      logEntries.push({ type: "snipe_failed", restaurantName: d.restaurant.name, date: d.targetDate, reason: `existing reservations could not be read (HTTP ${lookup.status}) — not booking blind` });
    }
    await appendLog(env, logEntries);
    return;
  }

  const budget = Number(env.SUBREQUEST_BUDGET) > 0 ? Number(env.SUBREQUEST_BUDGET) : DEFAULT_SUBREQUEST_BUDGET;
  const plan = planPolling(due.length, budget, SNIPE_DURATION_MS);
  const shared = { taken: [...lookup.reservations], budgetLeft: budget - 1 /* reservations lookup */ - 1 /* ntfy */ };
  const deadline = Date.now() + SNIPE_DURATION_MS;
  await Promise.all(due.map((d) => env.RESY_KV.put(d.runningKey, "1", { expirationTtl: 60 }).catch(() => {})));

  const results = await Promise.all(due.map(async (d) => {
    const pre = shared.taken.find((r) => r.venueId === d.restaurant.resyVenueId && r.date === d.targetDate);
    if (pre) {
      await env.RESY_KV.put(d.doneKey, "already-booked", { expirationTtl: 86400 * 90 }).catch(() => {});
      return null;
    }
    if (plan.pollsEach === 0) {
      return { d, result: { restaurantName: d.restaurant.name, date: d.targetDate, success: false, reason: `too many restaurants drop at once for this Worker's subrequest budget (${budget})` } };
    }
    const result = await snipe({ ...d, authToken, paymentMethodId, plan, shared, deadline });
    return { d, result };
  }));

  // The tick is over: release the in-progress markers (they also expire on their own).
  await Promise.all(due.map((d) => env.RESY_KV.delete(d.runningKey).catch(() => {})));

  for (const item of results) {
    if (!item) continue;
    const { d, result } = item;
    if (result.uncertain) await env.RESY_KV.put(`hold:${d.targetDate}`, "uncertain", { expirationTtl: 86400 }).catch(() => {});
    if (result.success || result.uncertain) {
      // Never try this venue+date again, including when the outcome is unknown.
      await env.RESY_KV.put(d.doneKey, result.success ? "booked" : "uncertain", { expirationTtl: 86400 * 90 }).catch(() => {});
    }
    logEntries.push({ type: result.success ? "booked" : result.uncertain ? "uncertain" : "snipe_failed", ...result });
    // One push per drop: on success/uncertain immediately, on failure only on the last minute of the window.
    const lastTick = !inDropWindow(nyMinutes(now) + 1, d.restaurant.dropMinutes, DROP_WINDOW_MINUTES);
    if (result.success || result.uncertain || lastTick) await notify(ntfyTopic, result);
  }
  await appendLog(env, logEntries);
}

// ─── HTTP ─────────────────────────────────────────────────────────────────────

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

const RESY_HOSTS = new Set(["api.resy.com", "resy.com", "www.resy.com"]);
const NOT_FORWARDED = new Set(["host", "content-length", "connection", "x-api-key", "accept-encoding"]);

function resyUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === "https:" && RESY_HOSTS.has(u.hostname) && !u.port && !u.username && !u.password ? u : null;
  } catch {
    return null;
  }
}

/**
 * Make one request to Resy on the app's behalf and hand the answer back as it
 * came. Only Resy's own hosts, only GET and POST, nothing stored or logged.
 */
async function relayToResy(request) {
  const body = await request.json().catch(() => null);
  let target = resyUrl(body && body.url);
  const method = body && (body.method === "POST" ? "POST" : body.method === "GET" || body.method == null ? "GET" : null);
  if (!target || !method) return json({ error: "Only GET or POST to Resy's own https addresses can be relayed." }, 400);

  const headers = {};
  if (body.headers && typeof body.headers === "object") {
    for (const [name, value] of Object.entries(body.headers)) {
      if (typeof value === "string" && !NOT_FORWARDED.has(name.toLowerCase()) && !name.toLowerCase().startsWith("cf-")) headers[name] = value;
    }
  }
  const cookies = [];
  try {
    let upstream;
    for (let hop = 0; ; hop++) {
      upstream = await fetch(target.toString(), {
        method,
        headers,
        body: method === "POST" && typeof body.body === "string" ? body.body : undefined,
        redirect: "manual",
        signal: AbortSignal.timeout(20000),
      });
      cookies.push(...(upstream.headers.getSetCookie ? upstream.headers.getSetCookie() : []));
      // Follow a redirect only for a GET, and only while it stays on Resy.
      const next = method === "GET" && upstream.status >= 301 && upstream.status <= 308 && hop < 3
        ? resyUrl(new URL(upstream.headers.get("location") || "", target).toString())
        : null;
      if (!next) break;
      target = next;
    }
    const out = new Headers({ "x-resy-relay": "upstream", "x-resy-set-cookie": JSON.stringify(cookies), "Cache-Control": "no-store" });
    const type = upstream.headers.get("content-type");
    if (type) out.set("content-type", type);
    return new Response([204, 205, 304].includes(upstream.status) ? null : upstream.body, { status: upstream.status, headers: out });
  } catch (err) {
    return json({ error: "Could not reach Resy", detail: err && err.name }, 502);
  }
}

function sanitizePrefs(input) {
  const p = input && typeof input === "object" ? input : {};
  const days = Array.isArray(p.preferredDays) ? p.preferredDays.filter((d) => typeof d === "string").slice(0, 7) : [];
  const windows = {};
  if (p.dayTimeWindows && typeof p.dayTimeWindows === "object") {
    for (const [day, w] of Object.entries(p.dayTimeWindows)) {
      if (w && typeof w.start === "string" && typeof w.end === "string") windows[day] = { start: w.start, end: w.end };
    }
  }
  const blackout = Array.isArray(p.blackoutDates) ? p.blackoutDates.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).slice(0, 200) : [];
  return { preferredDays: days, dayTimeWindows: windows, blackoutDates: blackout };
}

async function handleFetch(request, env) {
  const url = new URL(request.url);

  // Fail closed: without a configured secret nothing is served.
  if (!env.RELAY_SECRET) {
    return json({ error: "Worker is not configured: set the RELAY_SECRET secret (npx wrangler secret put RELAY_SECRET)." }, 503);
  }
  if (!safeEqual(request.headers.get("X-API-Key") ?? "", env.RELAY_SECRET)) {
    return json({ error: "Unauthorized" }, 401);
  }

  if (url.pathname === "/fetch" && request.method === "POST") return relayToResy(request);

  if (url.pathname === "/config" && request.method === "POST") {
    const body = await request.json().catch(() => null);
    if (!body) return json({ error: "Invalid JSON" }, 400);
    if (typeof body.authToken !== "string" || !body.authToken) return json({ error: "authToken required" }, 400);
    if (!Number.isInteger(body.paymentMethodId) || body.paymentMethodId <= 0) return json({ error: "paymentMethodId required" }, 400);

    const accepted = [];
    const rejected = [];
    for (const r of Array.isArray(body.restaurants) ? body.restaurants.slice(0, 40) : []) {
      const v = validateRestaurant(r);
      if (v.ok) accepted.push({ ...v.restaurant, dropMinutes: undefined });
      else rejected.push({ id: r?.id ?? null, name: r?.name ?? null, reason: v.reason });
    }

    await env.RESY_KV.put("config", JSON.stringify({
      authToken: body.authToken,
      paymentMethodId: body.paymentMethodId,
      ntfyTopic: typeof body.ntfyTopic === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(body.ntfyTopic) ? body.ntfyTopic : null,
      prefs: sanitizePrefs(body.prefs),
      restaurants: accepted,
      updatedAt: new Date().toISOString(),
    }));
    return json({ ok: true, restaurantCount: accepted.length, rejected });
  }

  if (url.pathname === "/config" && request.method === "DELETE") {
    await env.RESY_KV.delete("config");
    return json({ ok: true });
  }

  if (url.pathname === "/status" && request.method === "GET") {
    const raw = await env.RESY_KV.get("config").catch(() => null);
    if (!raw) return json({ configured: false });
    const { authToken, paymentMethodId, ntfyTopic, prefs, restaurants = [], updatedAt } = JSON.parse(raw);
    const logRaw = await env.RESY_KV.get("log").catch(() => null);
    return json({
      configured: true,
      hasAuth: Boolean(authToken),
      hasPayment: Boolean(paymentMethodId),
      hasNtfy: Boolean(ntfyTopic),
      preferredDays: prefs?.preferredDays ?? [],
      updatedAt,
      restaurants: restaurants.map((r) => ({
        id: r.id, name: r.name, enabled: r.enabled, dropTime: r.dropTime, advanceDays: r.advanceDays, partySize: r.partySize,
      })),
      recentLog: (logRaw ? JSON.parse(logRaw) : []).slice(0, 15),
    });
  }

  return json({ error: "Not found" }, 404);
}

export { handleCron, handleFetch };
