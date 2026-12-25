import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { isSafeOutboundUrl } from "@/lib/appUrl";
import { _resetResyCaches, lookupExistingReservations, parseReservations } from "@/lib/resyBooking";
import { createMonitorState, updateSnapshot } from "@/lib/resyMonitor";
import type { AvailabilitySlot } from "@/lib/resyApi";

describe("reservation lookup never reports an unknown answer as known", () => {
  const realFetch = globalThis.fetch;
  beforeEach(() => _resetResyCaches());
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

  it("a failed lookup is unknown even when an older good answer is cached", async () => {
    globalThis.fetch = vi.fn(async () => ok({ reservations: [] })) as unknown as typeof fetch;
    expect(await lookupExistingReservations("tok")).toEqual({ reservations: [], known: true });

    globalThis.fetch = vi.fn(async () => new Response("denied", { status: 403 })) as unknown as typeof fetch;
    // The cached answer still serves ordinary callers for a few minutes...
    expect((await lookupExistingReservations("tok")).known).toBe(true);
    // ...but an unattended booker asks fresh, and a failure is "unknown".
    expect((await lookupExistingReservations("tok", { fresh: true })).known).toBe(false);

    globalThis.fetch = vi.fn(async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
    expect((await lookupExistingReservations("tok", { fresh: true })).known).toBe(false);
  });

  it("an unrecognised 200 payload is unknown, not 'no reservations'", async () => {
    for (const body of [{ message: "ok" }, "text", null, { reservations: "none" }, { reservations: [{ when: "soon" }] }]) {
      _resetResyCaches();
      globalThis.fetch = vi.fn(async () => ok(body)) as unknown as typeof fetch;
      expect((await lookupExistingReservations("tok", { fresh: true })).known, JSON.stringify(body)).toBe(false);
    }
  });

  it("parses the shapes it does understand, normalising ids and date separators", () => {
    expect(parseReservations({ reservations: [{ venue: { id: { resy: "418" }, name: "Lilia" }, when: "2026-02-13T20:00:00", num_seats: 4 }] }))
      .toEqual([{ reservationId: "", venue: "Lilia", venueId: 418, date: "2026-02-13", time: "20:00", partySize: 4 }]);
    expect(parseReservations([{ venue_id: 6194, day: "2026-02-14", time_slot: "19:30:00", reservation_id: 9 }]))
      .toEqual([{ reservationId: "9", venue: "", venueId: 6194, date: "2026-02-14", time: "19:30", partySize: 2 }]);
    expect(parseReservations({ reservations: [] })).toEqual([]);
    expect(parseReservations({})).toBeNull();
  });
});

describe("outbound URL guard", () => {
  it("rejects trailing-dot, single-label, CGNAT, bare-IP and credentialed hosts", () => {
    for (const bad of [
      "https://localhost./x", "https://x.internal./", "https://100.64.0.1/", "https://intranet/", "https://8.8.8.8/",
      "https://user:pw@example.com/", "https://0x7f000001/", "https://printer.local/",
    ]) {
      expect(isSafeOutboundUrl(bad), bad).toBe(false);
    }
    expect(isSafeOutboundUrl("https://hooks.slack.com/services/T/B/x")).toBe(true);
  });
});

describe("login throttle under parallel guessing", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });
  it("lets through only the allowed number of simultaneous attempts", async () => {
    process.env.APP_PASSWORD = "correct horse battery";
    const { POST } = await import("../app/api/session/route");
    const { _resetLoginThrottle } = await import("@/lib/auth");
    _resetLoginThrottle();
    const attempt = (i: number) =>
      POST(new Request("https://app.example.com/api/session", {
        method: "POST",
        headers: { host: "app.example.com", "content-type": "application/json", "x-real-ip": "203.0.113.50" },
        body: JSON.stringify({ name: "Hope", password: `parallel-guess-${i}` }),
      }));
    const statuses = (await Promise.all(Array.from({ length: 40 }, (_, i) => attempt(i)))).map((r) => r.status);
    expect(statuses.filter((s) => s === 401).length).toBeLessThanOrEqual(8);
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThanOrEqual(32);
    _resetLoginThrottle();
  }, 15_000);

  it("a correct password still signs in and clears the count", async () => {
    process.env.APP_PASSWORD = "correct horse battery";
    const { POST } = await import("../app/api/session/route");
    const { _resetLoginThrottle, loginLockoutSeconds } = await import("@/lib/auth");
    _resetLoginThrottle();
    for (let i = 0; i < 10; i++) {
      const res = await POST(new Request("https://app.example.com/api/session", {
        method: "POST",
        headers: { host: "app.example.com", "content-type": "application/json", "x-real-ip": "203.0.113.51" },
        body: JSON.stringify({ name: "Hope", password: "correct horse battery" }),
      }));
      expect(res.status).toBe(200);
    }
    expect(loginLockoutSeconds("203.0.113.51")).toBe(0);
  });
});

describe("a date opened for the first time is a baseline, not news", () => {
  const restaurant = { id: "pastis", name: "Pastis", resyVenueId: 6484, resyUrl: "https://resy.com/x", advanceDays: 27 };
  const slot = (date: string, time: string): AvailabilitySlot => ({
    id: `6484-${date}-${time}`, venueId: 6484, venueName: "Pastis", date, time, dateTime: `${date} ${time}:00`,
    tableType: "Dining", minParty: 2, maxParty: 2, configToken: `c-${date}-${time}`, resyUrl: "",
  });
  it("does not alert for old tables on a date that was listed but not loaded before", () => {
    const state = createMonitorState();
    // First poll: Feb 13 opened; Feb 20 known to have tables but not loaded.
    updateSnapshot(state, restaurant, [slot("2026-02-13", "19:00")], { complete: false, authoritativeDates: ["2026-02-13"], unopenedDates: ["2026-02-20"], now: 0 });
    // Feb 13 sells out, so Feb 20 is opened for the first time.
    const d = updateSnapshot(state, restaurant, [slot("2026-02-20", "19:00"), slot("2026-02-20", "20:00")], { complete: true, now: 60_000 });
    expect(d.newSlots).toHaveLength(0);
    // A table appearing on Feb 20 afterwards IS news.
    const e = updateSnapshot(state, restaurant, [slot("2026-02-20", "19:00"), slot("2026-02-20", "20:00"), slot("2026-02-20", "21:00")], { complete: true, now: 120_000 });
    expect(e.newSlots.map((s) => s.time)).toEqual(["21:00"]);
  });
});
