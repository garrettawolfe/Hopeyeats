/**
 * Every path that can book, racing every other, against a fake Resy that
 * records what was really booked. Only global fetch and Redis are faked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeKV } from "./helpers/fakeKv";
import { restaurants } from "@/data/restaurants";
import { getAuthConfig, issueSessionToken, sealSecret, SESSION_COOKIE } from "@/lib/auth";
import { _resetBookingLocks, accountKeyFor, bookingLock } from "@/lib/bookingLock";
import { addDays, nyDateString, weekdayName } from "@/lib/nyTime";
import { setRedisForTests } from "@/lib/redis";
import { _resetResyCaches, parseReservations } from "@/lib/resyBooking";
import { saveSnipe, type StoredSnipe } from "@/lib/snipeStore";
import { parseReservations as parseInWorker } from "../../cf-worker/lib.js";
import { handleCron } from "../../cf-worker/handlers.js";

vi.mock("@/lib/qstash", () => ({ getQStashClient: () => null, verifyQStashSignature: async () => true }));

const DATE = (() => {
  let d = addDays(nyDateString(), 3);
  while (weekdayName(d) !== "friday") d = addDays(d, 1);
  return d;
})();
const [A, B] = restaurants.filter((r) => r.resyVenueId && r.resyUrl && r.reservationMethod === "resy");
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const saved = { ...process.env };

let booked: string[];
let onRoster: Array<Record<string, unknown>>;
let reservationReads: number;
let reservationsReply: (read: number) => Response | null;
let bookReply: (attempt: number) => Response | null;
let detailsDelay: number;
let kv: FakeKV;

beforeEach(() => {
  process.env.APP_PASSWORD = "correct horse battery";
  process.env.APP_URL = "https://app.example.com";
  setRedisForTests((kv = new FakeKV()));
  _resetResyCaches();
  _resetBookingLocks();
  booked = [];
  onRoster = [];
  reservationReads = 0;
  reservationsReply = () => null;
  bookReply = () => null;
  detailsDelay = 50;
  vi.stubGlobal("fetch", vi.fn(async (url: unknown, init?: { body?: string }) => {
    const u = String(url);
    if (u.includes("/2/user")) return json({ id: 7, payment_method_id: 42, em_address: "same@account" });
    if (u.includes("/3/user/reservations")) return reservationsReply(++reservationReads) ?? json({ reservations: [...onRoster] });
    if (u.includes("/4/venue/calendar")) return json({ last_calendar_day: DATE, scheduled: [{ date: DATE, inventory: { reservation: "available" } }] });
    if (u.includes("/4/find")) {
      const b = JSON.parse(init!.body!);
      return json({ results: { venues: [{ slots: [{ date: { start: `${b.day} 19:00:00` }, config: { token: `c|${b.venue_id}|${b.day}`, type: "D" } }] }] } });
    }
    if (u.includes("/3/details")) {
      await wait(detailsDelay);
      return json({ book_token: { value: `bt|${JSON.parse(init!.body!).config_id}` } });
    }
    if (u.includes("/3/book")) {
      const token = new URLSearchParams(init!.body!).get("book_token")!;
      booked.push(token);
      await wait(60);
      const refusal = bookReply(booked.length);
      if (refusal) {
        if (refusal.status < 500) booked.pop();
        return refusal;
      }
      const [, , venue, date] = token.split("|");
      onRoster.push({ venue: { id: { resy: Number(venue) } }, day: date, time_slot: "19:00:00" });
      return json({ reservation_id: booked.length, resy_token: "r" });
    }
    return new Response("", { status: 200 });
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  setRedisForTests(null);
  process.env = { ...saved };
});

const headers = () => {
  const cfg = getAuthConfig();
  if (!cfg.ok) throw new Error("auth");
  return { cookie: `${SESSION_COOKIE}=${issueSessionToken("g", cfg)}`, host: "app.example.com", "content-type": "application/json" };
};
const saveFor = (id: string, r: typeof A, token: string, dropInMs = 300) => saveSnipe({
  id, owner: "g", restaurantIds: [r.id], restaurantNames: [r.name], dates: [DATE], preferredTimes: ["19:00"], timeRadius: 30,
  snipeWindowSeconds: 4, partySize: 2, dropTime: "10:00", dropAt: new Date(Date.now() + dropInMs).toISOString(),
  sealedAuthToken: sealSecret(token), status: "waiting", createdAt: new Date().toISOString(),
} as StoredSnipe);
const runCron = async (id: string) => {
  const { POST } = await import("../app/api/cron/snipe-scheduler/route");
  return (await POST(new Request("https://app.example.com/api/cron/snipe-scheduler", { method: "POST", body: JSON.stringify({ snipeId: id }) }))).json();
};
const tap = async (r: typeof A, extra: Record<string, unknown> = {}) => {
  const { POST } = await import("../app/api/resy-book/route");
  const res = await POST(new Request("https://app.example.com/api/resy-book", {
    method: "POST", headers: headers(),
    body: JSON.stringify({ authToken: "tokA", configToken: `c|${r.resyVenueId}|${DATE}`, date: DATE, time: "19:00", partySize: 2, restaurantName: r.name, ...extra }),
  }));
  return { status: res.status, body: await res.json() };
};
const autoBook = async (r: typeof A, signal?: AbortSignal) => {
  const { POST } = await import("../app/api/resy-monitor/route");
  const res = await POST(new Request("https://app.example.com/api/resy-monitor", {
    method: "POST", headers: headers(), signal,
    body: JSON.stringify({ authToken: "tokA", clientId: `c-${r.id}-${Math.random()}`, restaurantIds: [r.id], autoBookIds: [r.id], partySize: 2, autoBookFilters: { preferredDays: ["friday"], dayTimeWindows: { friday: { start: "18:00", end: "21:00" } }, blackoutDates: [] } }),
  }));
  return res.text().catch(() => "");
};

describe("one evening, one booking — whichever paths race", () => {
  it("two snipes, even when the account was logged in twice with different tokens", async () => {
    await saveFor("a", A, "tokA");
    await saveFor("b", B, "tokB");
    await Promise.all([runCron("a"), runCron("b")]);
    expect(booked).toHaveLength(1);
  }, 20_000);

  it("a snipe and auto-book", async () => {
    detailsDelay = 800;
    await saveFor("a", A, "tokA", 1500);
    await Promise.all([runCron("a"), autoBook(B)]);
    expect(booked).toHaveLength(1);
  }, 20_000);

  it("a tap and auto-book", async () => {
    detailsDelay = 800;
    const auto = autoBook(A);
    await vi.waitFor(() => expect(reservationReads).toBeGreaterThan(0), { timeout: 8000 });
    await Promise.all([auto, tap(B)]);
    expect(booked).toHaveLength(1);
  }, 20_000);

  it("a second snipe still books when the first is definitely refused", async () => {
    bookReply = (n) => (n === 1 && !refusedOnce ? ((refusedOnce = true), json({ message: "taken" }, 412)) : null);
    let refusedOnce = false;
    await saveFor("a", A, "tokA");
    await saveFor("b", B, "tokA");
    const results = await Promise.all([runCron("a"), runCron("b")]);
    expect(booked).toHaveLength(1);
    expect(results.filter((r) => r.booked)).toHaveLength(1);
  }, 20_000);

  it("a refused override does not erase an earlier unclear attempt", async () => {
    let n = 0;
    bookReply = () => (++n === 1 ? json({}, 502) : n === 2 ? json({ message: "taken" }, 412) : null);
    expect((await tap(A)).status).toBe(502);
    expect((await tap(B, { skipConflictCheck: true })).status).toBe(422);
    await autoBook(B);
    expect(n).toBe(2);
  }, 20_000);

  it("auto-book does nothing for a page closed while its poll was queued", async () => {
    detailsDelay = 600;
    const first = autoBook(A);
    await vi.waitFor(() => expect(reservationReads).toBeGreaterThan(0), { timeout: 8000 });
    onRoster = [];
    const page = new AbortController();
    const queued = autoBook(B, page.signal).catch(() => "");
    await wait(100);
    page.abort();
    await Promise.all([first, queued]);
    await wait(1500);
    expect(booked).toHaveLength(1);
    expect(booked[0]).toContain(`|${A.resyVenueId}|`);
  }, 20_000);

  it("two people overriding at once cannot both book", async () => {
    const [one, two] = [bookingLock("acct"), bookingLock("acct")];
    await one.acquire(DATE);
    await one.settle(DATE, "uncertain");
    const both = await Promise.all([one.acquire(DATE, { override: true }), two.acquire(DATE, { override: true })]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
  });

  it("an unclear answer blocks unattended booking for that evening afterwards", async () => {
    bookReply = (n) => (n === 1 ? json({}, 502) : null);
    expect((await tap(A)).status).toBe(502);
    await autoBook(B);
    expect(booked).toHaveLength(1);
    // A person who has been warned can still decide to go ahead.
    const warned = await tap(B);
    expect(warned.body).toMatchObject({ conflict: true });
    expect(warned.body.error).toMatch(/never got a clear answer/);
    expect((await tap(B, { skipConflictCheck: true })).body.success).toBe(true);
  }, 20_000);
});

describe("unreadable reservations", () => {
  it("one bad answer at booking time does not kill a snipe", async () => {
    reservationsReply = (n) => (n === 2 ? new Response("", { status: 503 }) : null);
    await saveFor("a", A, "tokA");
    expect((await runCron("a")).booked).toBe(true);
  }, 20_000);

  it("tap-to-book asks before booking blind", async () => {
    reservationsReply = () => new Response("", { status: 503 });
    const res = await tap(A);
    expect(res.status).toBe(409);
    expect(res.body.conflict).toBe(true);
    expect(booked).toHaveLength(0);
  });

  it("the Worker does not book when the reply is not a reservation list", async () => {
    const store = new Map<string, string>([["config", JSON.stringify({
      authToken: "t", paymentMethodId: 42,
      prefs: { preferredDays: ["friday"], dayTimeWindows: { friday: { start: "18:00", end: "21:00" } }, blackoutDates: [] },
      restaurants: [{ id: "x", name: "X", resyVenueId: 418, advanceDays: 28, dropTime: "10:00", partySize: 2 }],
    })]]);
    const env = { RESY_KV: { get: async (k: string) => store.get(k) ?? null, put: async (k: string, v: string) => void store.set(k, v), delete: async (k: string) => void store.delete(k) } };
    reservationsReply = () => json({ message: "temporarily unavailable" });
    await handleCron(env, new Date("2026-12-18T15:00:20Z"));
    expect(booked).toHaveLength(0);
    expect(store.get("log")).toMatch(/could not be read/);
  });
});

describe("reservation dates", () => {
  it("app and Worker agree, and read UTC timestamps as New York time", () => {
    const utcOnly = { reservations: [{ venue: { id: { resy: 1 } }, when: "2027-01-16T01:00:00Z" }] };
    const both = { reservations: [{ venue: { id: { resy: 1 } }, when: "2027-01-16T01:00:00Z", day: "2027-01-15", time_slot: "20:00:00" }] };
    for (const parse of [parseReservations, parseInWorker]) {
      expect(parse(utcOnly)![0]).toMatchObject({ date: "2027-01-15", time: "20:00" });
      expect(parse(both)![0]).toMatchObject({ date: "2027-01-15", time: "20:00" });
      expect(parse({ message: "x" })).toBeNull();
    }
  });
});

describe("booking lock ownership", () => {
  it("only the holder can free it, and nobody overrides one in flight", async () => {
    const key = accountKeyFor("id:7");
    const one = bookingLock(key);
    const two = bookingLock(key);
    expect((await one.acquire(DATE)).ok).toBe(true);
    await two.settle(DATE, "rejected");
    expect(await two.acquire(DATE, { override: true })).toEqual({ ok: false, state: "held" });
    await one.settle(DATE, "rejected");
    expect((await two.acquire(DATE)).ok).toBe(true);
  });
  it("refuses when storage fails", async () => {
    kv.set = async () => { throw new Error("down"); };
    expect((await bookingLock("k").acquire(DATE)).ok).toBe(false);
  });
});
