import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createMonitorState, updateSnapshot, type MonitoredRestaurant } from "@/lib/resyMonitor";
import type { AvailabilitySlot } from "@/lib/resyApi";
import {
  classifyHttpFailure,
  openTableRestaurantUrl,
  parseOpenTableAvailability,
  parseSevenRoomsAvailability,
  sevenRoomsBookingUrl,
  sevenRoomsRangeUrl,
  summariseDateOutcomes,
} from "@/lib/externalMonitor";
import { sanitizeCookieString } from "@/lib/syncedCookies";
import { normalizeSettings } from "@/lib/settings";
import { buildWorkerRestaurants } from "@/lib/workerSync";
import { sanitizeNotificationConfig } from "@/lib/notifications";

const restaurant: MonitoredRestaurant = { id: "lilia", name: "Lilia", resyVenueId: 418, resyUrl: "https://resy.com/x", advanceDays: 28 };
const slot = (date: string, time: string): AvailabilitySlot => ({
  id: `418-${date}-${time}-Dining`, venueId: 418, venueName: "Lilia", date, time, dateTime: `${date} ${time}:00`,
  tableType: "Dining", minParty: 2, maxParty: 2, configToken: `c-${date}-${time}`, resyUrl: "",
});

describe("slot diffing", () => {
  it("treats the first successful check as a baseline, not as new", () => {
    const state = createMonitorState();
    const d = updateSnapshot(state, restaurant, [slot("2026-02-13", "19:00")]);
    expect(d.isFirstCheck).toBe(true);
    expect(d.newSlots).toHaveLength(0);
    expect(d.totalAvailable).toBe(1);
  });

  it("reports a slot that appears later as new, once", () => {
    const state = createMonitorState();
    updateSnapshot(state, restaurant, [slot("2026-02-13", "19:00")], { complete: true, now: 0 });
    const d = updateSnapshot(state, restaurant, [slot("2026-02-13", "19:00"), slot("2026-02-13", "20:00")], { complete: true, now: 60_000 });
    expect(d.newSlots.map((s) => s.time)).toEqual(["20:00"]);
    const again = updateSnapshot(state, restaurant, [slot("2026-02-13", "19:00"), slot("2026-02-13", "20:00")], { complete: true, now: 120_000 });
    expect(again.newSlots).toHaveLength(0);
  });

  it("a blocked poll (snapshot untouched) does not make every slot look new afterwards", () => {
    // The route does not call updateSnapshot at all for a failed check. The old code
    // recorded [] here, so the next good poll announced every existing table as new.
    const state = createMonitorState();
    const tables = [slot("2026-02-13", "19:00"), slot("2026-02-13", "20:00")];
    updateSnapshot(state, restaurant, tables, { complete: true, now: 0 });
    // ... blocked poll happens: nothing recorded ...
    const after = updateSnapshot(state, restaurant, tables, { complete: true, now: 20 * 60_000 });
    expect(after.newSlots).toHaveLength(0);
    expect(after.droppedSlots).toHaveLength(0);
  });

  it("a partial check adds what it saw but does not forget or 'drop' what it could not see", () => {
    const state = createMonitorState();
    updateSnapshot(state, restaurant, [slot("2026-02-13", "19:00"), slot("2026-02-14", "19:00")], { complete: true, now: 0 });
    // Only Feb 13 could be read this time, and it has one more table.
    const partial = updateSnapshot(state, restaurant, [slot("2026-02-13", "19:00"), slot("2026-02-13", "21:00")], { complete: false, now: 60_000 });
    expect(partial.newSlots.map((s) => s.time)).toEqual(["21:00"]);
    expect(partial.droppedSlots).toHaveLength(0);
    expect(partial.totalAvailable).toBe(3);
    // Next full check still has Feb 14 → it is not announced as new.
    const full = updateSnapshot(state, restaurant, [slot("2026-02-13", "19:00"), slot("2026-02-13", "21:00"), slot("2026-02-14", "19:00")], { complete: true, now: 120_000 });
    expect(full.newSlots).toHaveLength(0);
  });

  it("on a partial check, replaces slots only for dates it has a full answer for", () => {
    const state = createMonitorState();
    updateSnapshot(state, restaurant, [slot("2026-02-13", "19:00"), slot("2026-02-14", "19:00"), slot("2026-02-15", "19:00")], { complete: true, now: 0 });
    // Feb 13 re-read (19:00 is gone, 20:00 appeared); Feb 14 is now sold out per the calendar; Feb 15 was not opened.
    const d = updateSnapshot(state, restaurant, [slot("2026-02-13", "20:00")], {
      complete: false,
      authoritativeDates: ["2026-02-13", "2026-02-14"],
      now: 60_000,
    });
    expect(d.newSlots.map((s) => `${s.date} ${s.time}`)).toEqual(["2026-02-13 20:00"]);
    expect(d.droppedSlots.map((s) => `${s.date} ${s.time}`).sort()).toEqual(["2026-02-13 19:00", "2026-02-14 19:00"]);
    const known = [...state.snapshots.get("lilia")!.slots.values()].map((s) => `${s.date} ${s.time}`).sort();
    expect(known).toEqual(["2026-02-13 20:00", "2026-02-15 19:00"]);
  });

  it("suppresses a flapping slot for ten minutes, then reports it again", () => {
    const state = createMonitorState();
    const a = slot("2026-02-13", "19:00");
    updateSnapshot(state, restaurant, [], { complete: true, now: 0 });
    expect(updateSnapshot(state, restaurant, [a], { complete: true, now: 60_000 }).newSlots).toHaveLength(1);
    updateSnapshot(state, restaurant, [], { complete: true, now: 120_000 });
    expect(updateSnapshot(state, restaurant, [a], { complete: true, now: 180_000 }).newSlots).toHaveLength(0);
    updateSnapshot(state, restaurant, [], { complete: true, now: 240_000 });
    expect(updateSnapshot(state, restaurant, [a], { complete: true, now: 60_000 + 11 * 60_000 }).newSlots).toHaveLength(1);
  });

  it("keeps separate clients' state separate", () => {
    const desktop = createMonitorState();
    const phone = createMonitorState();
    updateSnapshot(desktop, restaurant, [], { complete: true, now: 0 });
    updateSnapshot(phone, restaurant, [], { complete: true, now: 0 });
    const a = slot("2026-02-13", "19:00");
    expect(updateSnapshot(desktop, restaurant, [a], { complete: true, now: 60_000 }).newSlots).toHaveLength(1);
    // The desktop seeing it first must not hide it from the phone.
    expect(updateSnapshot(phone, restaurant, [a], { complete: true, now: 61_000 }).newSlots).toHaveLength(1);
  });
});

describe("Resy availability outcomes", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.resetModules();
  });
  async function findWith(response: () => Response | Promise<Response>) {
    vi.resetModules();
    globalThis.fetch = vi.fn(async () => response()) as unknown as typeof fetch;
    const api = await import("@/lib/resyApi");
    return { api, result: await api.findAvailabilityDetailed(418, "2026-02-13", 2, undefined, "Lilia", { minGapMs: 0 }) };
  }
  const venue = (slots: unknown[]) => JSON.stringify({ results: { venues: [{ venue: { id: { resy: 418 }, name: "Lilia" }, slots }] } });

  it("ok with zero slots is a real 'nothing available'", async () => {
    const { result } = await findWith(() => new Response(venue([]), { status: 200 }));
    expect(result.ok).toBe(true);
  });
  it("an empty venue list means the id is unknown, not fully booked", async () => {
    const { result } = await findWith(() => new Response(JSON.stringify({ results: { venues: [] } }), { status: 200 }));
    expect(result).toMatchObject({ ok: false, reason: "venue_not_found" });
  });
  it("403, and 5xx without an API body, are a block", async () => {
    expect((await findWith(() => new Response("", { status: 500 }))).result).toMatchObject({ ok: false, reason: "blocked" });
    expect((await findWith(() => new Response("<html>Request unsuccessful. Incapsula</html>", { status: 403 }))).result).toMatchObject({ ok: false, reason: "blocked" });
  });
  it("a 5xx with Resy's own JSON error is an error, not a block", async () => {
    const { result } = await findWith(() => new Response('{"error":{"status-code":"500"}}', { status: 500 }));
    expect(result).toMatchObject({ ok: false, reason: "error" });
  });
  it("429 is rate limiting, and the next call returns immediately instead of sleeping through the backoff", async () => {
    const { api, result } = await findWith(() => new Response("", { status: 429 }));
    expect(result).toMatchObject({ ok: false, reason: "rate_limited" });
    const t0 = Date.now();
    const next = await api.findAvailabilityDetailed(418, "2026-02-13", 2, undefined, "Lilia", { minGapMs: 0 });
    expect(next).toMatchObject({ ok: false, reason: "rate_limited" });
    expect(Date.now() - t0).toBeLessThan(1000);
  });
  it("a network failure is an error", async () => {
    const { result } = await findWith(() => { throw new TypeError("fetch failed"); });
    expect(result).toMatchObject({ ok: false, reason: "error" });
  });
  it("checkVenueAvailability reports failed / partial / ok and stops on an unknown venue", async () => {
    const { api } = await findWith(() => new Response("", { status: 200 }));
    // Feb 13 answers with one table; Feb 14 fails.
    globalThis.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const day = JSON.parse(String(init?.body)).day as string;
      return day === "2026-02-13"
        ? new Response(venue([{ date: { start: "2026-02-13 19:00:00", end: "" }, config: { id: 1, token: "t", type: "Dining" }, size: { min: 2, max: 2 } }]), { status: 200 })
        : new Response('{"x":1}', { status: 502 });
    }) as unknown as typeof fetch;
    const partial = await api.checkVenueAvailability(418, "Lilia", "https://resy.com/x", ["2026-02-13", "2026-02-14"], 2);
    expect(partial.status).toBe("partial");
    expect(partial.slots).toHaveLength(1);
    expect(partial.okDates).toEqual(["2026-02-13"]);

    const calls = vi.fn(async () => new Response(JSON.stringify({ results: { venues: [] } }), { status: 200 }));
    globalThis.fetch = calls as unknown as typeof fetch;
    const unknown = await api.checkVenueAvailability(1, "Nope", "https://resy.com/x", ["2026-02-13", "2026-02-14", "2026-02-15", "2026-02-16"], 2, undefined, 4);
    expect(unknown).toMatchObject({ status: "failed", failure: "venue_not_found", slots: [] });
    expect(calls.mock.calls.length).toBeLessThanOrEqual(2);
  });
  it("the calendar distinguishes an unknown venue from a sold-out one", async () => {
    vi.resetModules();
    const api = await import("@/lib/resyApi");
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ scheduled: [], last_calendar_day: null }), { status: 200 })) as unknown as typeof fetch;
    expect(await api.fetchVenueCalendar(1, "2026-02-01", "2026-03-01", 2)).toMatchObject({ ok: false, reason: "venue_not_found" });
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
      last_calendar_day: "2026-03-01",
      scheduled: [
        { date: "2026-02-13", inventory: { reservation: "sold-out" } },
        { date: "2026-02-14", inventory: { reservation: "available" } },
        { date: "2026-02-15", inventory: { reservation: "closed" } },
      ],
    }), { status: 200 })) as unknown as typeof fetch;
    expect(await api.fetchVenueCalendar(418, "2026-02-01", "2026-03-01", 2)).toMatchObject({ ok: true, availableDates: ["2026-02-14"], lastCalendarDay: "2026-03-01" });
  });
});

describe("SevenRooms / OpenTable parsing", () => {
  // Trimmed from a real response of sevenrooms.com/api-yoa/availability/widget/range (2026-12).
  const sevenRooms = {
    status: 200,
    data: {
      availability: {
        "2026-12-27": [
          {
            name: "Dinner Sun",
            times: [
              { time_iso: "2026-12-27 17:00:00", time: "5:00 PM", type: "book", access_persistent_id: "abc", public_time_slot_description: "Omakase" },
              { time_iso: "2026-12-27 17:15:00", time: "5:15 PM", type: "request", access_persistent_id: null, is_requestable: true },
              { time_iso: "2026-12-27 21:00:00", time: "9:00 PM", type: "book", access_persistent_id: "def", public_time_slot_description: "Cocktail Bar" },
              { time_iso: "2026-12-27 21:00:00", time: "9:00 PM", type: "book", access_persistent_id: "ghi", public_time_slot_description: "Omakase" },
            ],
          },
        ],
        "2026-12-28": [],
      },
    },
  };

  it("counts only instantly bookable SevenRooms times and merges duplicate times", () => {
    const slots = parseSevenRoomsAvailability(sevenRooms, 2)!;
    expect(slots.map((s) => `${s.date} ${s.time}`)).toEqual(["2026-12-27 17:00", "2026-12-27 21:00"]);
    expect(slots[1].label).toBe("Cocktail Bar / Omakase");
  });
  it("returns null (unreadable), not an empty list, for an unexpected SevenRooms shape", () => {
    expect(parseSevenRoomsAvailability({ status: 404, msg: "Could not find resource" }, 2)).toBeNull();
    expect(parseSevenRoomsAvailability({ data: { availability: [] } }, 2)).toBeNull();
    expect(parseSevenRoomsAvailability(null, 2)).toBeNull();
    expect(parseSevenRoomsAvailability({ data: { availability: {} } }, 2)).toEqual([]);
  });
  it("builds the verified SevenRooms range URL (MM-DD-YYYY, at most 3 days)", () => {
    const url = new URL(sevenRoomsRangeUrl("tokyorecordbar", "2026-12-27", 4));
    expect(url.pathname).toBe("/api-yoa/availability/widget/range");
    expect(url.searchParams.get("start_date")).toBe("12-27-2026");
    expect(url.searchParams.get("num_days")).toBe("3");
    expect(url.searchParams.get("party_size")).toBe("4");
  });
  it("parses OpenTable-style availability and rejects unknown shapes", () => {
    expect(parseOpenTableAvailability({ availability: [{ datetime: "2026-02-13T19:00:00" }, { datetime: "2026-02-13T19:00:00" }, { time: "20:30" }] }, "2026-02-13", 2))
      .toEqual([{ date: "2026-02-13", time: "19:00", partySize: 2 }, { date: "2026-02-13", time: "20:30", partySize: 2 }]);
    expect(parseOpenTableAvailability({ message: "Access Denied" }, "2026-02-13", 2)).toBeNull();
    expect(parseOpenTableAvailability("<html>", "2026-02-13", 2)).toBeNull();
  });
  it("classifies refusals separately from other failures", () => {
    for (const s of [401, 403, 429, 503]) expect(classifyHttpFailure(s)).toBe("blocked");
    for (const s of [404, 500, 502]) expect(classifyHttpFailure(s)).toBe("error");
  });
  it("summarises per-date outcomes without turning a block into 'no availability'", () => {
    expect(summariseDateOutcomes([{ ok: true, slots: [] }, { ok: true, slots: [] }])).toMatchObject({ status: "ok", slots: [] });
    expect(summariseDateOutcomes([{ ok: false, reason: "blocked" }])).toMatchObject({ status: "blocked", slots: [] });
    expect(summariseDateOutcomes([{ ok: false, reason: "error" }, { ok: false, reason: "error" }])).toMatchObject({ status: "error" });
    const partial = summariseDateOutcomes([{ ok: true, slots: [{ date: "2026-02-13", time: "19:00", partySize: 2 }] }, { ok: false, reason: "blocked" }]);
    expect(partial.status).toBe("partial");
    expect(partial.slots).toHaveLength(1);
  });
  it("builds deep links", () => {
    expect(openTableRestaurantUrl("don-angie-new-york")).toBe("https://www.opentable.com/r/don-angie-new-york");
    expect(openTableRestaurantUrl("x", "2026-02-13", "19:30", 4)).toBe("https://www.opentable.com/r/x?covers=4&dateTime=2026-02-13T19%3A30");
    expect(sevenRoomsBookingUrl("pearlbox")).toBe("https://www.sevenrooms.com/explore/pearlbox/reservations/create/search");
    expect(sevenRoomsBookingUrl("pearlbox", "2026-02-13", 2, "20:30")).toBe("https://www.sevenrooms.com/explore/pearlbox/reservations/create/search?date=2026-02-13&party_size=2&start_time=20%3A30");
  });
});

describe("external monitor routes (network mocked)", () => {
  const saved = { ...process.env };
  const realFetch = globalThis.fetch;
  let cookie = "";
  beforeEach(async () => {
    process.env.APP_PASSWORD = "correct horse battery";
    const { getAuthConfig, issueSessionToken, SESSION_COOKIE } = await import("@/lib/auth");
    const cfg = getAuthConfig();
    if (!cfg.ok) throw new Error("no auth config");
    cookie = `${SESSION_COOKIE}=${issueSessionToken("Hope", cfg)}`;
  });
  afterEach(() => {
    process.env = { ...saved };
    globalThis.fetch = realFetch;
    vi.resetModules();
  });
  const post = (path: string, body: unknown) =>
    new Request(`https://app.example.com${path}`, {
      method: "POST",
      headers: { host: "app.example.com", origin: "https://app.example.com", cookie, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const events = async (res: Response) => (await res.text()).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);

  it("SevenRooms: an unknown venue slug is 'unknown_venue', a refusal is 'blocked', and neither is 'ok with no slots'", async () => {
    globalThis.fetch = vi.fn(async (url: string) => {
      if (String(url).includes("venue=pearlbox")) return new Response('{"status":400,"msg":"no venue provided"}', { status: 400 });
      return new Response("denied", { status: 403 });
    }) as unknown as typeof fetch;
    const { POST } = await import("../app/api/sevenrooms-monitor/route");
    const out = await events(await POST(post("/api/sevenrooms-monitor", { restaurantIds: ["pearlbox", "tokyo-record-bar"], partySize: 2, daysAhead: 6 })));
    const byId = Object.fromEntries(out.filter((e) => e.type === "result").map((e) => [e.restaurantId, e]));
    expect(byId["pearlbox"].status).toBe("unknown_venue");
    expect(byId["tokyo-record-bar"].status).toBe("blocked");
    expect(byId["tokyo-record-bar"].slots).toEqual([]);
  });

  it("OpenTable: stops at the first refusal and marks every restaurant blocked or unknown — never 'no slots'", async () => {
    const fetchMock = vi.fn(async () => new Response("<html>Access Denied</html>", { status: 403 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const { POST } = await import("../app/api/opentable-monitor/route");
    const out = (await events(await POST(post("/api/opentable-monitor", { partySize: 2 })))).filter((e) => e.type === "result");
    expect(out.length).toBeGreaterThan(0);
    for (const e of out) expect(["blocked", "unknown_venue"]).toContain(e.status);
    expect(out.some((e) => e.status === "ok")).toBe(false);
    // One refused request, not 14 per restaurant.
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("OpenTable: a 200 HTML interstitial is treated as a block, not as zero availability", async () => {
    globalThis.fetch = vi.fn(async () => new Response("<html>Just a moment…</html>", { status: 200, headers: { "content-type": "text/html" } })) as unknown as typeof fetch;
    const { POST } = await import("../app/api/opentable-monitor/route");
    const out = (await events(await POST(post("/api/opentable-monitor", { partySize: 2 })))).filter((e) => e.type === "result");
    expect(out.some((e) => e.status === "ok")).toBe(false);
  });
});

describe("input hygiene", () => {
  it("keeps only well-formed cookie pairs and blocks header injection", () => {
    expect(sanitizeCookieString("a=1; b=two; bad pair; =x; c=3")).toEqual({ raw: "a=1; b=two; c=3", count: 3 });
    expect(sanitizeCookieString("a=1\r\nX-Injected: yes")).toBeNull();
    expect(sanitizeCookieString("")).toBeNull();
    expect(sanitizeCookieString({} as unknown)).toBeNull();
    expect(sanitizeCookieString("a=" + "x".repeat(20_000))).toBeNull();
  });

  it("strips a stored Resy password and repairs bad settings", () => {
    const s = normalizeSettings({ resyPassword: "hunter2", resyAuthToken: "tok", partySize: 99, preferredDays: ["friday", 7], dayTimeWindows: { friday: { start: "19:00" } }, guestPhone: "555" });
    expect(JSON.stringify(s)).not.toContain("hunter2");
    expect(s).not.toHaveProperty("resyPassword");
    expect(s).not.toHaveProperty("guestPhone");
    expect(s.resyAuthToken).toBe("tok");
    expect(s.partySize).toBe(2);
    expect(s.preferredDays).toEqual(["friday"]);
    // A preferred day always has an explicit, bounded window.
    expect(s.dayTimeWindows.friday).toEqual({ start: "18:00", end: "21:30" });
  });

  it("drops unsafe notification targets", () => {
    expect(sanitizeNotificationConfig({ ntfy: { enabled: true, topic: "ok-topic_1" }, webhook: { enabled: true, url: "https://discord.com/api/webhooks/x", type: "discord" } }))
      .toEqual({ ntfy: { enabled: true, topic: "ok-topic_1" }, webhook: { enabled: true, url: "https://discord.com/api/webhooks/x", type: "discord" } });
    expect(sanitizeNotificationConfig({ ntfy: { enabled: true, topic: "../../admin" }, webhook: { enabled: true, url: "http://169.254.169.254/", type: "generic" } })).toEqual({});
    expect(sanitizeNotificationConfig({ ntfy: { enabled: true, topic: "t", server: "http://localhost:9000" } })).toEqual({ ntfy: { enabled: true, topic: "t" } });
    expect(sanitizeNotificationConfig(null)).toEqual({});
  });

  it("the Worker only receives restaurants with a known fixed drop time, in 24h form", () => {
    const { accepted, rejected } = buildWorkerRestaurants([{ id: "lilia", partySize: 4 }, { id: "kisa" }, { id: "commerce-inn" }, { id: "nope" }, { id: "don-angie" }]);
    expect(accepted.find((r) => r.id === "lilia")).toMatchObject({ dropTime: "10:00", advanceDays: 27, partySize: 4, resyVenueId: 418 });
    // "12:00 AM ET" must become midnight, not noon or "12".
    expect(accepted.find((r) => r.id === "kisa")?.dropTime).toBe("00:00");
    expect(rejected.map((r) => r.id).sort()).toEqual(["commerce-inn", "don-angie", "nope"]);
    for (const r of accepted) expect(r.dropTime).toMatch(/^\d{2}:\d{2}$/);
  });
});
