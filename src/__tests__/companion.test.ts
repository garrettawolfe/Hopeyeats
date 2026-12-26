import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeKV } from "./helpers/fakeKv";
import { getAuthConfig, issueSessionToken, SESSION_COOKIE } from "@/lib/auth";
import { DELETE, GET, POST, PUT } from "@/app/api/companion/route";
import { digestReport, fieldFor, nextDropWake, nextVisit, parseReport, type Report, type Seen } from "@/lib/companion";
import { addDays, weekdayName, zonedTimeToUtc } from "@/lib/nyTime";
import { _resetPushDedupe } from "@/lib/pushDedupe";
import { setRedisForTests } from "@/lib/redis";
import { restaurants } from "@/data/restaurants";
import { saveWatch, type WatchConfig } from "@/lib/watchStore";

const ALL_DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const config = (over: Partial<WatchConfig> = {}): WatchConfig => ({
  owner: "hope", topic: "a-long-topic", restaurantIds: ["don-angie", "pearlbox"], partySize: 2,
  filters: { preferredDays: ALL_DAYS, dayTimeWindows: Object.fromEntries(ALL_DAYS.map((d) => [d, { start: "18:00", end: "22:00" }])), blackoutDates: [] },
  updatedAt: "", ...over,
});
const at = (time: string, day = "2027-01-06") => zonedTimeToUtc(day, time).getTime();
const donAngie = restaurants.find((r) => r.id === "don-angie")!;

describe("which page the companion opens next", () => {
  it("takes the page looked at longest ago, only on wanted days, for the watched restaurants", () => {
    const now = at("14:00");
    const c = config({ filters: { ...config().filters, preferredDays: ["friday"] } });
    const first = nextVisit(c, {}, {}, now)!;
    expect(weekdayName(first.date)).toBe("friday");
    expect(["don-angie", "pearlbox"]).toContain(first.restaurantId);
    const seen: Record<string, Seen> = { [fieldFor(first.platform, first.restaurantId, first.date, 2)]: { tried: now, times: [] } };
    const second = nextVisit(c, seen, {}, now)!;
    expect(`${second.restaurantId} ${second.date}`).not.toBe(`${first.restaurantId} ${first.date}`);
    expect(first.at).toBeUndefined();
  });

  it("leaves a paused site alone, and rests overnight", () => {
    const now = at("14:00");
    expect(nextVisit(config(), {}, { pausedUntil: { opentable: now + 1 } }, now)!.platform).toBe("doordash");
    expect(nextVisit(config(), {}, { pausedUntil: { opentable: now + 1, doordash: now + 1 } }, now)).toBeNull();
    expect(nextVisit(config(), {}, {}, at("03:00"))).toBeNull();
  });

  it("hands out a release before it happens, repeats it until tables show, then stops", () => {
    const c = config({ restaurantIds: ["don-angie"] }); // 9 AM, 7 days ahead
    expect(nextVisit(c, {}, {}, at("08:57"))!.at).toBeUndefined();
    const drop = nextVisit(c, {}, {}, at("08:59"))!;
    expect(drop).toMatchObject({ restaurantId: "don-angie", date: addDays("2027-01-06", donAngie.advanceDays), at: at("09:00") });
    const field = fieldFor("opentable", "don-angie", drop.date, 2);
    const later = at("09:00") + 20_000;
    expect(nextVisit(c, { [field]: { tried: later, at: later, times: [] } }, {}, later)!.at).toBe(at("09:00"));
    expect(nextVisit(c, { [field]: { tried: later, at: later, times: ["19:00"] } }, {}, later)!.at).toBeUndefined();
    expect(nextVisit(c, {}, {}, at("09:04"))!.at).toBeUndefined();
  });

  it("says when to ask again for the next release", () => {
    const c = config({ restaurantIds: ["don-angie"] });
    expect(nextDropWake(c, at("08:00"))).toBe(at("09:00") - 75_000);
    expect(nextDropWake(c, at("08:59"))).toBe(at("09:00", "2027-01-07") - 75_000);
    expect(nextDropWake(config({ restaurantIds: ["pearlbox"] }), at("08:00"))).toBeNull();
  });
});

describe("what counts as news", () => {
  const report = (times: string[], over: Partial<Report> = {}): Report => ({ platform: "opentable", restaurant: donAngie, date: "2027-01-08", partySize: 2, status: "ok", times, ...over });
  const now = at("14:00");
  it("treats the first look as a baseline, then reports additions inside the wanted hours", () => {
    const a = digestReport(report(["19:00"]), undefined, config(), now);
    expect(a.fresh).toEqual([]);
    expect(digestReport(report(["17:00", "19:00", "20:00"]), a.seen, config(), now).fresh).toEqual(["20:00"]);
  });
  it("keeps what it knew when a page could not be read", () => {
    const before: Seen = { tried: 1, at: 1, times: ["19:00"] };
    const r = digestReport(report([], { status: "unreadable" }), before, config(), now);
    expect(r).toEqual({ fresh: [], seen: { tried: now, at: 1, times: ["19:00"], problem: "unreadable" } });
    expect(digestReport(report(["19:00"]), r.seen, config(), now).fresh).toEqual([]);
  });
  it("reports every table of a date that was released a moment ago", () => {
    const date = addDays("2027-01-06", donAngie.advanceDays);
    expect(digestReport(report(["19:00"], { date }), undefined, config(), at("09:00") + 5000).fresh).toEqual(["19:00"]);
  });
  it("only accepts reports about a restaurant on that platform, with real times", () => {
    const ok = { platform: "opentable", restaurantId: "don-angie", date: "2027-01-08", partySize: 2, status: "ok", times: ["19:00", "25:00", 5] };
    expect(parseReport(ok)?.times).toEqual(["19:00"]);
    for (const bad of [{ platform: "doordash" }, { restaurantId: "lilia" }, { date: "tomorrow" }, { status: "fine" }, { partySize: 0 }]) expect(parseReport({ ...ok, ...bad })).toBeNull();
  });
});

describe("/api/companion", () => {
  const env = { ...process.env };
  let kv: FakeKV;
  const pushes: Array<Record<string, unknown>> = [];
  let ntfyUp = true;
  beforeEach(() => {
    process.env.APP_PASSWORD = "a-long-test-password";
    kv = new FakeKV(); setRedisForTests(kv); _resetPushDedupe(); pushes.length = 0; ntfyUp = true;
    vi.useFakeTimers({ toFake: ["Date"], now: at("14:00") });
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      pushes.push({ body: init?.body, headers: init?.headers });
      return new Response("{}", { status: ntfyUp ? 200 : 500 });
    }));
  });
  afterEach(() => { setRedisForTests(null); vi.useRealTimers(); vi.unstubAllGlobals(); process.env = { ...env }; });

  const signedIn = (user = "Hope") => {
    const auth = getAuthConfig(); if (!auth.ok) throw new Error("auth");
    return { cookie: `${SESSION_COOKIE}=${issueSessionToken(user, auth)}` };
  };
  const req = (method: string, headers: Record<string, string>, body?: unknown) =>
    new Request("https://app.test/api/companion", { method, headers: { ...headers, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const pair = async () => ({ authorization: `Bearer ${((await (await PUT(req("PUT", signedIn()))).json()) as { key: string }).key}` });
  const report = (times: string[], over = {}) => ({ platform: "opentable", restaurantId: "don-angie", date: "2027-01-08", partySize: 2, status: "ok", times, ...over });

  it("pairs one key at a time, keeps only its hash, and forgets it on unpairing", async () => {
    await saveWatch(config());
    const first = await pair();
    expect(JSON.stringify([...kv.strings, ...[...kv.hashes].map(([k, v]) => [k, [...v]])])).not.toContain(first.authorization.slice(7));
    expect((await (await GET(req("GET", first))).json()).next).toBeTruthy();
    const second = await pair();
    expect((await GET(req("GET", first))).status).toBe(401);
    expect((await GET(req("GET", second))).status).toBe(200);
    await DELETE(req("DELETE", signedIn()));
    expect((await GET(req("GET", second))).status).toBe(401);
  });

  it("a key opens this route only, and a session cannot post reports", async () => {
    const key = await pair();
    expect((await PUT(req("PUT", key))).status).toBe(401);
    expect((await DELETE(req("DELETE", key))).status).toBe(401);
    expect((await POST(req("POST", signedIn(), report([])))).status).toBe(403);
  });

  it("pushes a new table once, with a link to it, and shows it in the app", async () => {
    await saveWatch(config());
    const key = await pair();
    const post = async (times: string[]) => (await POST(req("POST", key, report(times)))).json();
    expect(await post(["19:00"])).toMatchObject({ alerted: 0 });
    expect(await post(["19:00", "20:00"])).toMatchObject({ alerted: 1, url: expect.stringContaining("dateTime=2027-01-08T20%3A00") });
    expect(await post(["19:00", "20:00"])).toMatchObject({ alerted: 0 });
    expect(pushes).toHaveLength(1);
    const view = await (await GET(req("GET", signedIn()))).json();
    expect(view.results["don-angie"].slots.map((s: { time: string }) => s.time)).toEqual(["19:00", "20:00"]);
    expect((await (await GET(req("GET", signedIn("Someone")))).json()).results).toEqual({});
  });

  it("tries again when the push did not go out", async () => {
    await saveWatch(config());
    const key = await pair();
    await POST(req("POST", key, report([])));
    ntfyUp = false;
    expect(await (await POST(req("POST", key, report(["20:00"])))).json()).toMatchObject({ alerted: 0 });
    ntfyUp = true;
    expect(await (await POST(req("POST", key, report(["20:00"])))).json()).toMatchObject({ alerted: 1 });
  });

  it("rests a site for an hour after it asks if a human is there", async () => {
    await saveWatch(config({ restaurantIds: ["don-angie"] }));
    const key = await pair();
    await POST(req("POST", key, report([], { status: "blocked" })));
    expect((await (await GET(req("GET", key))).json()).next).toBeNull();
    vi.setSystemTime(at("15:01"));
    expect((await (await GET(req("GET", key))).json()).next).toBeTruthy();
  });

  it("asks for background alerts first", async () => {
    const res = await (await GET(req("GET", await pair()))).json();
    expect(res.next).toBeNull();
    expect(res.reason).toMatch(/Alerts with this page closed/);
  });
});
