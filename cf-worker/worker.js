/**
 * Resy Sniper Worker — Cloudflare Worker
 *
 * Features:
 * - Cron-triggered auto-snipe at exact booking window open times
 * - KV-backed config (auth token, restaurant list, booking history)
 * - ntfy.sh push notifications for success/failure
 * - Relay proxy for Resy notify/book POSTs (bypasses Imperva WAF)
 *
 * Setup:
 *   cd cf-worker
 *   npx wrangler kv namespace create RESY_KV   # copy the id into wrangler.toml
 *   npx wrangler deploy
 *   npx wrangler secret put RELAY_SECRET        # any strong random string
 *
 * Endpoints:
 *   POST /config    — store auth token + restaurant config
 *   GET  /status    — read config summary + recent bookings
 *   POST /snipe     — manually trigger immediate snipe
 *   POST /          — legacy relay proxy (notify/book pass-through)
 */

const RESY_API_BASE = "https://api.resy.com";
const RESY_API_KEY = "VbWk7s3L4KiK5fzlO7JD3Q5EYolJI7n5";

// ─── Date/Time Helpers ────────────────────────────────────────────────────────

function getETDateStr(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(d);
  const y = parts.find(p => p.type === "year").value;
  const mo = parts.find(p => p.type === "month").value;
  const da = parts.find(p => p.type === "day").value;
  return `${y}-${mo}-${da}`;
}

function getETTimeStr() {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(new Date());
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// ─── Resy API ─────────────────────────────────────────────────────────────────

function resyHeaders(authToken, booking = false) {
  const origin = booking ? "https://widgets.resy.com" : "https://resy.com";
  return {
    Authorization: `ResyAPI api_key="${RESY_API_KEY}"`,
    "X-Resy-Auth-Token": authToken,
    "X-Resy-Universal-Auth": authToken,
    Accept: "application/json",
    "Content-Type": "application/x-www-form-urlencoded",
    Origin: origin,
    Referer: `${origin}/`,
    "X-Origin": origin,
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Accept-Language": "en-US,en;q=0.9",
    "Cache-Control": "no-cache",
  };
}

async function findSlots(venueId, date, partySize, authToken) {
  const url = `${RESY_API_BASE}/4/find?` + new URLSearchParams({
    lat: "0", long: "0",
    day: date,
    party_size: String(partySize),
    venue_id: String(venueId),
  });
  try {
    const res = await fetch(url, { headers: resyHeaders(authToken) });
    if (!res.ok) return [];
    const data = await res.json();
    const slots = data?.results?.venues?.[0]?.slots ?? [];
    return slots.map(s => ({
      configId: s.config?.id,
      date: (s.date?.start ?? "").split(" ")[0] || date,
      time: ((s.date?.start ?? "").split(" ")[1] ?? "").slice(0, 5),
      type: s.config?.type ?? "Standard",
    })).filter(s => s.configId && s.time);
  } catch {
    return [];
  }
}

async function getBookToken(configId, date, partySize, authToken) {
  try {
    const res = await fetch(`${RESY_API_BASE}/3/details`, {
      method: "POST",
      headers: resyHeaders(authToken, true),
      body: new URLSearchParams({ config_id: configId, day: date, party_size: String(partySize) }).toString(),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.book_token?.value ?? null;
  } catch {
    return null;
  }
}

async function bookSlot(bookToken, paymentMethodId, authToken) {
  try {
    const res = await fetch(`${RESY_API_BASE}/3/book`, {
      method: "POST",
      headers: resyHeaders(authToken, true),
      body: new URLSearchParams({
        book_token: bookToken,
        struct_payment_method: JSON.stringify({ id: paymentMethodId }),
        source_id: "resy.com-venue-details",
      }).toString(),
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  } catch (e) {
    return { ok: false, status: 0, data: { error: String(e) } };
  }
}

// ─── Snipe Loop ───────────────────────────────────────────────────────────────

async function snipe(restaurant, authToken, paymentMethodId, durationMs = 27000) {
  const { resyVenueId, name, advanceDays = 28, preferredTimes = [], partySize = 2 } = restaurant;
  const targetDate = getETDateStr(advanceDays);
  const deadline = Date.now() + durationMs;
  let attempts = 0;

  while (Date.now() < deadline) {
    attempts++;
    try {
      const slots = await findSlots(resyVenueId, targetDate, partySize, authToken);

      if (slots.length > 0) {
        // Pick preferred time if configured, otherwise first available
        let chosen = slots[0];
        if (preferredTimes.length > 0) {
          for (const pt of preferredTimes) {
            const match = slots.find(s => s.time >= pt);
            if (match) { chosen = match; break; }
          }
        }

        const bookToken = await getBookToken(chosen.configId, chosen.date, partySize, authToken);
        if (bookToken) {
          const result = await bookSlot(bookToken, paymentMethodId, authToken);
          if (result.ok) {
            const rsvpId = result.data?.resy_token ?? result.data?.reservation_id ?? "confirmed";
            return { success: true, restaurantName: name, date: chosen.date, time: chosen.time, partySize, attempts, rsvpId };
          }
        }
      }
    } catch { /* continue */ }

    const remaining = deadline - Date.now();
    if (remaining > 1200) await sleep(1000);
  }

  return { success: false, restaurantName: name, date: targetDate, attempts };
}

// ─── Notifications ────────────────────────────────────────────────────────────

async function notify(ntfyTopic, result) {
  if (!ntfyTopic) return;
  const title = result.success ? `Booked: ${result.restaurantName}` : `Snipe failed: ${result.restaurantName}`;
  const msg = result.success
    ? `${result.date} at ${result.time} for ${result.partySize} — ${result.attempts} attempts`
    : `No slot found after ${result.attempts} attempts for ${result.date}`;
  try {
    await fetch(`https://ntfy.sh/${ntfyTopic}`, {
      method: "POST",
      headers: {
        Title: title,
        Priority: result.success ? "urgent" : "low",
        Tags: result.success ? "tada,fork_and_knife" : "x",
        "Content-Type": "text/plain",
      },
      body: msg,
    });
  } catch { /* non-fatal */ }
}

// ─── Logging ──────────────────────────────────────────────────────────────────

async function appendLog(env, entry) {
  try {
    const raw = await env.RESY_KV.get("log");
    const log = raw ? JSON.parse(raw) : [];
    log.unshift({ ...entry, ts: new Date().toISOString() });
    await env.RESY_KV.put("log", JSON.stringify(log.slice(0, 50)));
  } catch { /* non-fatal */ }
}

// ─── Cron Handler ─────────────────────────────────────────────────────────────

async function handleCron(env, ctx) {
  const raw = await env.RESY_KV.get("config").catch(() => null);
  if (!raw) return;

  const config = JSON.parse(raw);
  const { authToken, paymentMethodId, ntfyTopic, restaurants = [] } = config;
  if (!authToken || !paymentMethodId) return;

  const etTime = getETTimeStr(); // e.g. "09:00"
  const [etHour, etMin] = etTime.split(":").map(Number);
  const totalCurrentMin = etHour * 60 + etMin;

  for (const restaurant of restaurants) {
    if (!restaurant.enabled || !restaurant.resyVenueId) continue;

    const dropTime = restaurant.bookingTime ?? "10:00";
    const [dropHour, dropMin] = dropTime.split(":").map(Number);
    const totalDropMin = dropHour * 60 + dropMin;
    const diff = totalCurrentMin - totalDropMin;

    // Only snipe in the [0, +2] minute window after drop time
    if (diff < 0 || diff > 2) continue;

    const targetDate = getETDateStr(restaurant.advanceDays ?? 28);
    const bookedKey = `booked:${restaurant.resyVenueId}:${targetDate}`;
    const alreadyBooked = await env.RESY_KV.get(bookedKey).catch(() => null);
    if (alreadyBooked) continue;

    // Run snipe in background so cron handler doesn't time out
    ctx.waitUntil((async () => {
      const result = await snipe(restaurant, authToken, paymentMethodId, 27000);
      if (result.success) {
        await env.RESY_KV.put(bookedKey, JSON.stringify(result), { expirationTtl: 86400 * 90 });
      }
      await appendLog(env, { type: result.success ? "booked" : "snipe_failed", ...result });
      await notify(ntfyTopic, result);
    })());
  }
}

// ─── HTTP Handlers ────────────────────────────────────────────────────────────

function jsonResponse(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json", ...extra },
  });
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-API-Key",
};

async function handleFetch(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS });
  }

  // Auth: POST endpoints require X-API-Key matching RELAY_SECRET
  if (request.method === "POST" && path !== "/") {
    const apiKey = request.headers.get("X-API-Key") ?? "";
    if (env.RELAY_SECRET && apiKey !== env.RELAY_SECRET) {
      return jsonResponse({ error: "Unauthorized" }, 401, CORS);
    }
  }

  // ── POST /config — store config from HopeYeats ──────────────────────────────
  if (path === "/config" && request.method === "POST") {
    const body = await request.json().catch(() => null);
    if (!body) return jsonResponse({ error: "Invalid JSON" }, 400, CORS);
    if (!body.authToken) return jsonResponse({ error: "authToken required" }, 400, CORS);

    await env.RESY_KV.put("config", JSON.stringify({
      authToken: body.authToken,
      paymentMethodId: body.paymentMethodId,
      ntfyTopic: body.ntfyTopic ?? null,
      restaurants: body.restaurants ?? [],
      updatedAt: new Date().toISOString(),
    }));

    return jsonResponse({ ok: true, restaurantCount: body.restaurants?.length ?? 0 }, 200, CORS);
  }

  // ── GET /status — read config summary + recent logs ─────────────────────────
  if (path === "/status" && request.method === "GET") {
    const raw = await env.RESY_KV.get("config").catch(() => null);
    if (!raw) return jsonResponse({ configured: false }, 200, CORS);

    const { authToken, paymentMethodId, ntfyTopic, restaurants = [], updatedAt } = JSON.parse(raw);
    const logRaw = await env.RESY_KV.get("log").catch(() => null);
    const recentLog = logRaw ? JSON.parse(logRaw) : [];

    return jsonResponse({
      configured: true,
      hasAuth: !!authToken,
      hasPayment: !!paymentMethodId,
      ntfyTopic,
      updatedAt,
      restaurants: restaurants.map(r => ({
        id: r.id, name: r.name, enabled: r.enabled,
        resyVenueId: r.resyVenueId, dropTime: r.bookingTime ?? "10:00",
        nextDropDate: r.resyVenueId ? getETDateStr(r.advanceDays ?? 28) : null,
      })),
      recentLog: recentLog.slice(0, 10),
    }, 200, CORS);
  }

  // ── POST /snipe — manual immediate snipe trigger ─────────────────────────────
  if (path === "/snipe" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    const raw = await env.RESY_KV.get("config").catch(() => null);
    if (!raw) return jsonResponse({ error: "Not configured — POST /config first" }, 400, CORS);

    const config = JSON.parse(raw);
    const restaurant = config.restaurants?.find(r => r.id === body.restaurantId);
    if (!restaurant) return jsonResponse({ error: "Restaurant not found in config" }, 404, CORS);

    const result = await snipe(restaurant, config.authToken, config.paymentMethodId, body.durationMs ?? 27000);

    if (result.success) {
      const targetDate = getETDateStr(restaurant.advanceDays ?? 28);
      await env.RESY_KV.put(`booked:${restaurant.resyVenueId}:${targetDate}`, JSON.stringify(result), { expirationTtl: 86400 * 90 });
    }
    await appendLog(env, { type: result.success ? "booked" : "snipe_failed", ...result });
    await notify(config.ntfyTopic, result);

    return jsonResponse(result, 200, CORS);
  }

  // ── POST / — legacy relay proxy (Resy notify/book pass-through) ───────────────
  if (path === "/" && request.method === "POST") {
    let payload;
    try { payload = await request.json(); } catch {
      return jsonResponse({ error: "Invalid JSON" }, 400, CORS);
    }

    const { headers, body, url: relayUrl, secret } = payload;

    // Legacy secret check (keep backwards compatibility)
    if (env.RELAY_SECRET && secret !== env.RELAY_SECRET) {
      const apiKey = request.headers.get("X-API-Key") ?? "";
      if (apiKey !== env.RELAY_SECRET) {
        return jsonResponse({ error: "Unauthorized" }, 401, CORS);
      }
    }

    if (!headers || !body || !relayUrl) {
      return jsonResponse({ error: "headers, body, and url required" }, 400, CORS);
    }

    // Only allow proxying to Resy
    if (!relayUrl.startsWith("https://api.resy.com/")) {
      return jsonResponse({ error: "Only api.resy.com URLs are allowed" }, 400, CORS);
    }

    try {
      const resyRes = await fetch(relayUrl, { method: "POST", headers, body });
      const resyBody = await resyRes.text();
      return jsonResponse({ status: resyRes.status, ok: resyRes.ok, body: resyBody }, 200, CORS);
    } catch (err) {
      return jsonResponse({ error: String(err) }, 502, CORS);
    }
  }

  return jsonResponse({
    name: "resy-sniper",
    endpoints: ["POST /config", "GET /status", "POST /snipe", "POST /"],
  }, 200, CORS);
}

// ─── Export ───────────────────────────────────────────────────────────────────

export default {
  async fetch(request, env, ctx) {
    return handleFetch(request, env, ctx);
  },
  async scheduled(event, env, ctx) {
    return handleCron(env, ctx);
  },
};
