import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
// The Cloudflare Worker is plain JS outside src/; these tests exercise its real code.
import {
  addDays,
  bookingConflict,
  dropDate,
  inDropWindow,
  nyDate,
  nyMinutes,
  parseHHMM,
  parseReservations,
  planPolling,
  rankSlotsInWindow,
  safeEqual,
  validateRestaurant,
  windowForDate,
} from "../../cf-worker/lib.js";
import { handleCron, handleFetch } from "../../cf-worker/handlers.js";

class FakeWorkerKV {
  store = new Map<string, string>();
  async get(key: string) {
    return this.store.get(key) ?? null;
  }
  async put(key: string, value: string) {
    this.store.set(key, value);
  }
  async delete(key: string) {
    this.store.delete(key);
  }
}

const utc = (iso: string) => new Date(iso);

describe("worker time rules", () => {
  it("uses New York wall-clock time in both seasons", () => {
    expect(nyMinutes(utc("2026-01-15T14:00:00Z"))).toBe(9 * 60); // EST
    expect(nyMinutes(utc("2026-07-15T13:00:00Z"))).toBe(9 * 60); // EDT
    expect(nyDate(utc("2026-01-15T02:30:00Z"))).toBe("2026-01-14");
  });

  it("the drop window is the drop minute plus two, and wraps midnight", () => {
    const drop = parseHHMM("10:00")!;
    expect(inDropWindow(drop - 1, drop)).toBe(false);
    expect(inDropWindow(drop, drop)).toBe(true);
    expect(inDropWindow(drop + 2, drop)).toBe(true);
    expect(inDropWindow(drop + 3, drop)).toBe(false);
    const late = parseHHMM("23:59")!;
    expect(inDropWindow(0, late)).toBe(true);
    expect(inDropWindow(1, late)).toBe(true);
    expect(inDropWindow(2, late)).toBe(false);
  });

  it("computes the target date by calendar days, not by adding 24h blocks across DST", () => {
    // Midnight drop on Mar 1 2026 (EST); 28 days later is Mar 29 (EDT).
    const now = utc("2026-03-01T05:00:30Z"); // 00:00:30 EST
    expect(addDays(dropDate(now, 0), 28)).toBe("2026-03-29");
    // The old code did now + 28*86400000 then formatted in ET → Mar 29 01:00 EDT happens to match here,
    // but going the other way across fall-back it lands on the previous day:
    const fall = utc("2026-10-25T04:00:30Z"); // 00:00:30 EDT
    expect(addDays(dropDate(fall, 0), 28)).toBe("2026-11-22");
    expect(nyDate(new Date(fall.getTime() + 28 * 86_400_000))).toBe("2026-11-21"); // what the old arithmetic gave
  });

  it("a drop just before midnight belongs to the day it started", () => {
    expect(dropDate(utc("2026-01-16T05:00:30Z"), parseHHMM("23:59")!)).toBe("2026-01-15");
  });
});

describe("worker config validation (nothing is defaulted)", () => {
  const good = { id: "lilia", name: "Lilia", resyVenueId: 418, advanceDays: 28, dropTime: "10:00", partySize: 2, enabled: true };
  it("accepts a complete restaurant", () => {
    expect(validateRestaurant(good)).toMatchObject({ ok: true, restaurant: { dropMinutes: 600, advanceDays: 28 } });
  });
  it("rejects a missing drop time or advance window instead of assuming 10:00 / 28 days", () => {
    expect(validateRestaurant({ ...good, dropTime: undefined })).toMatchObject({ ok: false, reason: "unknown drop time" });
    expect(validateRestaurant({ ...good, dropTime: "9" })).toMatchObject({ ok: false });
    expect(validateRestaurant({ ...good, dropTime: null })).toMatchObject({ ok: false });
    expect(validateRestaurant({ ...good, advanceDays: undefined })).toMatchObject({ ok: false, reason: "unknown advance window" });
    expect(validateRestaurant({ ...good, resyVenueId: null })).toMatchObject({ ok: false });
    expect(validateRestaurant({ ...good, partySize: 0 })).toMatchObject({ ok: false });
    expect(validateRestaurant(null)).toMatchObject({ ok: false });
  });
});

describe("worker slot selection", () => {
  const prefs = {
    preferredDays: ["friday", "saturday"],
    dayTimeWindows: { friday: { start: "19:00", end: "21:00" }, saturday: { start: "19:30", end: "21:30" } },
    blackoutDates: ["2026-02-20"],
  };
  it("has no window on non-preferred days, blackout dates, or days without a bounded window", () => {
    expect(windowForDate("2026-02-13", prefs)).toEqual({ start: 19 * 60, end: 21 * 60 }); // Friday
    expect(windowForDate("2026-02-12", prefs)).toBeNull(); // Thursday
    expect(windowForDate("2026-02-20", prefs)).toBeNull(); // blackout Friday
    expect(windowForDate("2026-02-13", { preferredDays: ["friday"], dayTimeWindows: {} })).toBeNull();
    expect(windowForDate("2026-02-13", { preferredDays: [], dayTimeWindows: prefs.dayTimeWindows })).toBeNull();
    expect(windowForDate("2026-02-13", undefined)).toBeNull();
    expect(windowForDate("2026-02-13", { preferredDays: ["friday"], dayTimeWindows: { friday: { start: "21:00", end: "19:00" } } })).toBeNull();
  });
  it("only ranks slots inside the window — never 'first at or after', never anything without a window", () => {
    const slots = [{ time: "17:00" }, { time: "22:45" }, { time: "19:00" }, { time: "20:15" }, { time: "21:00" }];
    const w = windowForDate("2026-02-13", prefs);
    expect(rankSlotsInWindow(slots, w).map((s: { time: string }) => s.time)).toEqual(["20:15", "19:00", "21:00"]);
    expect(rankSlotsInWindow([{ time: "22:45" }, { time: "17:00" }], w)).toEqual([]);
    expect(rankSlotsInWindow(slots, null)).toEqual([]);
  });
  it("detects an existing booking at the venue or in the same meal period", () => {
    const res = parseReservations({ reservations: [{ venue: { id: { resy: 418 } }, when: "2026-02-13 20:00:00" }] });
    expect(res).toEqual([{ venueId: 418, date: "2026-02-13", time: "20:00" }]);
    expect(bookingConflict(res, 418, "2026-02-13", "19:00")).toMatch(/already booked at this restaurant/);
    expect(bookingConflict(res, 999, "2026-02-13", "19:30")).toMatch(/dinner/);
    expect(bookingConflict(res, 999, "2026-02-13", "12:30")).toBeNull();
    expect(bookingConflict(res, 999, "2026-02-14", "19:30")).toBeNull();
  });
  it("splits the subrequest budget so several simultaneous drops stay under the limit", () => {
    const one = planPolling(1, 45, 25_000);
    const four = planPolling(4, 45, 25_000);
    expect(one.pollsEach).toBeGreaterThan(four.pollsEach);
    expect(four.pollsEach * 4 + 4 * 3 + 2).toBeLessThanOrEqual(45);
    expect(planPolling(20, 45, 25_000).pollsEach).toBe(0);
  });
  it("compares secrets without short-circuiting on content", () => {
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("abc", "abd")).toBe(false);
    expect(safeEqual("abc", "abcd")).toBe(false);
    expect(safeEqual("", "")).toBe(true);
    expect(safeEqual("abc", undefined as unknown as string)).toBe(false);
  });
});

describe("worker HTTP endpoints", () => {
  const req = (path: string, init: RequestInit & { key?: string } = {}) =>
    new Request(`https://worker.example${path}`, { ...init, headers: { ...(init.key ? { "X-API-Key": init.key } : {}), "content-type": "application/json" } });

  it("serves nothing when RELAY_SECRET is not set (fails closed)", async () => {
    const env = { RESY_KV: new FakeWorkerKV() };
    for (const [path, method] of [["/status", "GET"], ["/config", "POST"], ["/", "POST"], ["/snipe", "POST"]] as const) {
      const res = await handleFetch(req(path, { method, body: method === "POST" ? "{}" : undefined }), env);
      expect(res.status, `${method} ${path}`).toBe(503);
    }
    expect(env.RESY_KV.store.size).toBe(0);
  });

  it("requires the API key on every endpoint, including /status", async () => {
    const env = { RESY_KV: new FakeWorkerKV(), RELAY_SECRET: "s3cret-value" };
    expect((await handleFetch(req("/status"), env)).status).toBe(401);
    expect((await handleFetch(req("/status", { key: "wrong" }), env)).status).toBe(401);
    expect((await handleFetch(req("/config", { method: "POST", body: "{}", key: "" }), env)).status).toBe(401);
    expect((await handleFetch(req("/status", { key: "s3cret-value" }), env)).status).toBe(200);
  });

  it("no longer exposes the relay proxy or the manual snipe trigger", async () => {
    const env = { RESY_KV: new FakeWorkerKV(), RELAY_SECRET: "s3cret-value" };
    const relay = await handleFetch(req("/", { method: "POST", key: "s3cret-value", body: JSON.stringify({ url: "https://api.resy.com/3/book", headers: {}, body: "x" }) }), env);
    expect(relay.status).toBe(404);
    expect((await handleFetch(req("/snipe", { method: "POST", key: "s3cret-value", body: "{}" }), env)).status).toBe(404);
  });

  describe("POST /fetch", () => {
    const env = { RESY_KV: new FakeWorkerKV(), RELAY_SECRET: "s3cret-value" };
    const relay = (payload: unknown, key = "s3cret-value") => handleFetch(req("/fetch", { method: "POST", key, body: JSON.stringify(payload) }), env);
    afterEach(() => vi.unstubAllGlobals());

    it("needs the key and only talks to Resy", async () => {
      const upstream = vi.fn();
      vi.stubGlobal("fetch", upstream);
      expect((await relay({ url: "https://api.resy.com/4/find" }, "wrong")).status).toBe(401);
      for (const url of ["https://example.com/", "http://api.resy.com/x", "https://api.resy.com.evil.io/", "https://api.resy.com:8443/", "https://user@api.resy.com/", "nonsense"]) {
        expect((await relay({ url })).status, url).toBe(400);
      }
      expect((await relay({ url: "https://api.resy.com/3/book", method: "DELETE" })).status).toBe(400);
      expect(upstream).not.toHaveBeenCalled();
    });

    it("passes the request on and Resy's answer back, with cookies, without our key", async () => {
      const upstream = vi.fn(async () => {
        const h = new Headers({ "content-type": "application/json" });
        h.append("set-cookie", "incap_ses=abc; Max-Age=60");
        return new Response('{"ok":1}', { status: 500, headers: h });
      });
      vi.stubGlobal("fetch", upstream);
      const res = await relay({ url: "https://api.resy.com/3/book", method: "POST", headers: { Authorization: "ResyAPI x", "X-API-Key": "leak", Host: "evil" }, body: "a=1" });
      expect(res.status).toBe(500);
      expect(res.headers.get("x-resy-relay")).toBe("upstream");
      expect(JSON.parse(res.headers.get("x-resy-set-cookie")!)).toEqual(["incap_ses=abc; Max-Age=60"]);
      expect(await res.text()).toBe('{"ok":1}');
      const [url, init] = upstream.mock.calls[0] as unknown as [string, { method: string; headers: Record<string, string>; body: string }];
      expect(url).toBe("https://api.resy.com/3/book");
      expect(init).toMatchObject({ method: "POST", body: "a=1", headers: { Authorization: "ResyAPI x" } });
      expect(Object.keys(init.headers)).toEqual(["Authorization"]);
    });

    it("does not follow a redirect that leaves Resy, and reports its own failures as such", async () => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 302, headers: { location: "https://evil.example/" } })));
      expect((await relay({ url: "https://resy.com/" })).status).toBe(302);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("down"); }));
      const failed = await relay({ url: "https://api.resy.com/2/user" });
      expect(failed.status).toBe(502);
      expect(failed.headers.get("x-resy-relay")).toBeNull();
    });
  });

  it("stores config, rejects restaurants with unknown timing, and /status reveals no token or ntfy topic", async () => {
    const env = { RESY_KV: new FakeWorkerKV(), RELAY_SECRET: "s3cret-value" };
    const res = await handleFetch(req("/config", {
      method: "POST", key: "s3cret-value",
      body: JSON.stringify({
        authToken: "resy-token-xyz", paymentMethodId: 42, ntfyTopic: "private-topic-1",
        prefs: { preferredDays: ["friday"], dayTimeWindows: { friday: { start: "19:00", end: "21:00" } }, blackoutDates: [] },
        restaurants: [
          { id: "lilia", name: "Lilia", resyVenueId: 418, advanceDays: 28, dropTime: "10:00", partySize: 2 },
          { id: "rolling", name: "Rolling Place", resyVenueId: 5, advanceDays: 14, partySize: 2 },
        ],
      }),
    }), env);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, restaurantCount: 1 });
    expect(body.rejected).toEqual([{ id: "rolling", name: "Rolling Place", reason: "unknown drop time" }]);

    const status = await (await handleFetch(req("/status", { key: "s3cret-value" }), env)).text();
    expect(status).not.toContain("resy-token-xyz");
    expect(status).not.toContain("private-topic-1");
    expect(JSON.parse(status)).toMatchObject({ configured: true, hasAuth: true, hasNtfy: true });
  });

  it("rejects config without a payment method", async () => {
    const env = { RESY_KV: new FakeWorkerKV(), RELAY_SECRET: "s3cret-value" };
    const res = await handleFetch(req("/config", { method: "POST", key: "s3cret-value", body: JSON.stringify({ authToken: "t", paymentMethodId: 0, restaurants: [] }) }), env);
    expect(res.status).toBe(400);
  });
});

describe("worker cron", () => {
  let env: { RESY_KV: FakeWorkerKV; SUBREQUEST_BUDGET: string };
  let fetchMock: ReturnType<typeof vi.fn>;
  let booked: string[];
  let reservations: Array<Record<string, unknown>>;
  let slotsByVenue: Record<number, string[]>;
  let reservationsStatus: number;

  // Friday 2026-01-16 10:00:20 New York. 28 days later is Friday 2026-02-13.
  const DROP_NOW = utc("2026-01-16T15:00:20Z");
  const TARGET = "2026-02-13";

  const config = (overrides: Record<string, unknown> = {}) => ({
    authToken: "resy-token", paymentMethodId: 42, ntfyTopic: null,
    prefs: { preferredDays: ["friday"], dayTimeWindows: { friday: { start: "19:00", end: "21:00" } }, blackoutDates: [] },
    restaurants: [{ id: "lilia", name: "Lilia", resyVenueId: 418, advanceDays: 28, dropTime: "10:00", partySize: 2, enabled: true }],
    ...overrides,
  });

  beforeEach(() => {
    vi.useFakeTimers();
    env = { RESY_KV: new FakeWorkerKV(), SUBREQUEST_BUDGET: "45" };
    booked = [];
    reservations = [];
    slotsByVenue = { 418: ["17:30", "19:45", "22:15"] };
    reservationsStatus = 200;
    fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
      if (u.endsWith("/3/user/reservations")) return reservationsStatus === 200 ? json({ reservations }) : json({}, reservationsStatus);
      if (u.endsWith("/4/find")) {
        const body = JSON.parse(String(init?.body));
        const times = slotsByVenue[body.venue_id] ?? [];
        return json({ results: { venues: [{ slots: times.map((t) => ({ date: { start: `${body.day} ${t}:00` }, config: { token: `cfg|${body.venue_id}|${body.day}|${t}`, type: "Dining" } })) }] } });
      }
      if (u.endsWith("/3/details")) {
        expect(init?.headers).toMatchObject({ "Content-Type": "application/json" });
        return json({ book_token: { value: `bt:${JSON.parse(String(init?.body)).config_id}` } });
      }
      if (u.endsWith("/3/book")) {
        const token = new URLSearchParams(String(init?.body)).get("book_token") ?? "";
        booked.push(token);
        const [, venue, day, time] = token.replace("bt:", "").split("|");
        reservations.push({ venue: { id: { resy: Number(venue) } }, when: `${day} ${time}:00` });
        return json({ resy_token: `rsv-${booked.length}` });
      }
      throw new Error(`unexpected fetch ${u}`);
    });
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  async function runCron(now = DROP_NOW) {
    const p = handleCron(env, now);
    await vi.runAllTimersAsync();
    await p;
  }
  const log = () => JSON.parse(env.RESY_KV.store.get("log") ?? "[]") as Array<Record<string, unknown>>;

  it("books one table inside the window for the newly opened date", async () => {
    await env.RESY_KV.put("config", JSON.stringify(config()));
    await runCron();
    expect(booked).toEqual([`bt:cfg|418|${TARGET}|19:45`]);
    expect(log()[0]).toMatchObject({ type: "booked", date: TARGET, time: "19:45" });
  });

  it("does not book again on the following minutes of the same drop window (no double booking)", async () => {
    await env.RESY_KV.put("config", JSON.stringify(config()));
    await runCron(utc("2026-01-16T15:00:20Z"));
    await runCron(utc("2026-01-16T15:01:20Z"));
    await runCron(utc("2026-01-16T15:02:20Z"));
    expect(booked).toHaveLength(1);
  });

  it("does not book again even if its own 'done' marker is lost — Resy's reservation list is the source of truth", async () => {
    await env.RESY_KV.put("config", JSON.stringify(config()));
    await runCron(utc("2026-01-16T15:00:20Z"));
    for (const k of [...env.RESY_KV.store.keys()]) if (k.startsWith("done:")) env.RESY_KV.store.delete(k); // simulate stale KV read
    await runCron(utc("2026-01-16T15:01:20Z"));
    expect(booked).toHaveLength(1);
  });

  it("books nothing when the account already holds that evening elsewhere (e.g. a QStash snipe got it)", async () => {
    reservations.push({ venue: { id: { resy: 6194 } }, when: `${TARGET} 20:00:00` });
    await env.RESY_KV.put("config", JSON.stringify(config()));
    await runCron();
    expect(booked).toHaveLength(0);
    expect(log()[0].reason).toMatch(/already have a dinner reservation/);
  });

  it("books nothing when reservations cannot be read", async () => {
    reservationsStatus = 500;
    await env.RESY_KV.put("config", JSON.stringify(config()));
    await runCron();
    expect(booked).toHaveLength(0);
    expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith("/3/book"))).toBe(false);
    expect(log()[0].reason).toMatch(/not booking blind/);
  });

  it("books nothing when only out-of-window tables exist", async () => {
    slotsByVenue[418] = ["17:00", "22:30"];
    await env.RESY_KV.put("config", JSON.stringify(config()));
    await runCron();
    expect(booked).toHaveLength(0);
    expect(log()[0].reason).toMatch(/none inside your time window/);
  });

  it("books nothing when the target weekday has no window or is not preferred", async () => {
    await env.RESY_KV.put("config", JSON.stringify(config({ prefs: { preferredDays: ["saturday"], dayTimeWindows: { saturday: { start: "19:00", end: "21:00" } }, blackoutDates: [] } })));
    await runCron();
    expect(booked).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(log()[0]).toMatchObject({ type: "skipped" });
  });

  it("does nothing outside the drop window", async () => {
    await env.RESY_KV.put("config", JSON.stringify(config()));
    await runCron(utc("2026-01-16T14:59:30Z"));
    await runCron(utc("2026-01-16T15:03:30Z"));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("ignores a stored restaurant with no drop time (legacy config) instead of assuming 10:00", async () => {
    await env.RESY_KV.put("config", JSON.stringify(config({ restaurants: [{ id: "lilia", name: "Lilia", resyVenueId: 418, advanceDays: 28, partySize: 2, enabled: true }] })));
    await runCron();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("two restaurants dropping at the same minute cannot both take the same evening", async () => {
    slotsByVenue = { 418: ["19:45"], 3015: ["20:00"] };
    await env.RESY_KV.put("config", JSON.stringify(config({
      restaurants: [
        { id: "lilia", name: "Lilia", resyVenueId: 418, advanceDays: 28, dropTime: "10:00", partySize: 2, enabled: true },
        { id: "misi", name: "Misi", resyVenueId: 3015, advanceDays: 28, dropTime: "10:00", partySize: 2, enabled: true },
      ],
    })));
    await runCron();
    expect(booked).toHaveLength(1);
  });

  it("stays within the subrequest budget", async () => {
    slotsByVenue[418] = [];
    await env.RESY_KV.put("config", JSON.stringify(config()));
    await runCron();
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(45);
    expect(fetchMock.mock.calls.length).toBeGreaterThan(10);
  });

  it("re-checks reservations just before booking and backs off if another system booked that evening", async () => {
    await env.RESY_KV.put("config", JSON.stringify(config()));
    const original = fetchMock.getMockImplementation() as (url: string, init?: RequestInit) => Promise<Response>;
    let lookups = 0;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/3/user/reservations") && ++lookups > 1) {
        // Between the start of the tick and the booking, a scheduled snipe took dinner elsewhere.
        return new Response(JSON.stringify({ reservations: [{ venue: { id: { resy: 6194 } }, when: `${TARGET} 20:00:00` }] }), { status: 200 });
      }
      return original(url, init);
    });
    await runCron();
    expect(booked).toHaveLength(0);
    expect(log()[0].reason).toMatch(/already have a dinner reservation/);
  });

  it("a tick stops at its wall-clock deadline even when Resy is slow, and skips a date another tick is working on", async () => {
    slotsByVenue[418] = [];
    await env.RESY_KV.put("config", JSON.stringify(config()));
    const original = fetchMock.getMockImplementation() as (url: string, init?: RequestInit) => Promise<Response>;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      await new Promise((r) => setTimeout(r, 5000)); // every Resy call takes 5 s
      return original(url, init);
    });
    const started = Date.now();
    const first = handleCron(env, DROP_NOW);
    await vi.advanceTimersByTimeAsync(8000);
    // The next minute's tick starts while the first is still running: it must not join in.
    const callsBefore = fetchMock.mock.calls.length;
    const second = handleCron(env, utc("2026-01-16T15:01:20Z"));
    await vi.advanceTimersByTimeAsync(2000);
    await second;
    expect(fetchMock.mock.calls.length - callsBefore).toBeLessThanOrEqual(1);
    await vi.runAllTimersAsync();
    await first;
    expect(Date.now() - started).toBeLessThan(45_000);
  });

  it("after an unclear booking response it stops and never retries that date", async () => {
    await env.RESY_KV.put("config", JSON.stringify(config()));
    const original = fetchMock.getMockImplementation() as (url: string, init?: RequestInit) => Promise<Response>;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/3/book")) {
        booked.push("attempt");
        return new Response("upstream error", { status: 502 });
      }
      return original(url, init);
    });
    await runCron(utc("2026-01-16T15:00:20Z"));
    await runCron(utc("2026-01-16T15:01:20Z"));
    expect(booked).toEqual(["attempt"]);
    expect(log().some((e) => e.type === "uncertain")).toBe(true);
  });
});
