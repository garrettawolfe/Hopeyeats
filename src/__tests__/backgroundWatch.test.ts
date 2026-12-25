import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeKV } from "./helpers/fakeKv";
import { getAuthConfig, issueSessionToken, SESSION_COOKIE } from "@/lib/auth";
import { _resetPushDedupe, claimPush } from "@/lib/pushDedupe";
import { diffWatchSettings } from "@/lib/watchSettings";
import { runWatchRound } from "@/lib/backgroundWatch";
import { addDays, nyDateString, weekdayName } from "@/lib/nyTime";
import { setRedisForTests } from "@/lib/redis";
import { _resetResyPace, monitoringPausedUntil } from "@/lib/resyPace";
import { datePriority, emptyMemory, observe, type WatchMemory } from "@/lib/watchDiff";
import { getWatch, listWatches, loadMemory, parseWatchConfig, removeWatch, saveWatch } from "@/lib/watchStore";

describe("what counts as a new table", () => {
  const T = "2027-01-01";
  const look = (m: WatchMemory, now: number, readDates: string[], slots: string[], unopenedDates: string[] = [], horizon = "2027-02-01") =>
    observe(m, { readDates, unopenedDates, horizon, soldOutDates: readDates.filter((d) => !slots.some((s) => s.startsWith(d))), slots: slots.map((s) => ({ date: s.split(" ")[0], time: s.split(" ")[1] })) }, T, now);
  const news = (r: { fresh: Array<{ date: string; time: string }> }) => r.fresh.map((s) => `${s.date} ${s.time}`);
  const HOUR = 3_600_000;

  it("treats the first look as a baseline, then reports additions once", () => {
    const a = look(emptyMemory("s"), 1, ["2027-01-08"], ["2027-01-08 19:00"]);
    expect(news(a)).toEqual([]);
    const b = look(a.memory, 2, ["2027-01-08"], ["2027-01-08 19:00", "2027-01-08 20:00"]);
    expect(news(b)).toEqual(["2027-01-08 20:00"]);
    expect(news(look(b.memory, 3, ["2027-01-08"], ["2027-01-08 19:00", "2027-01-08 20:00"]))).toEqual([]);
  });

  it("does not repeat a flapping table within the hour, but does later", () => {
    let m = look(emptyMemory("s"), 1, ["2027-01-08"], []).memory;
    const open = look(m, 2, ["2027-01-08"], ["2027-01-08 20:00"]);
    expect(open.fresh).toHaveLength(1);
    m = look(open.memory, 3, ["2027-01-08"], []).memory;
    const again = look(m, 4, ["2027-01-08"], ["2027-01-08 20:00"]);
    expect(again.fresh).toHaveLength(0);
    m = look(again.memory, 5, ["2027-01-08"], []).memory;
    expect(look(m, 2 * HOUR, ["2027-01-08"], ["2027-01-08 20:00"]).fresh).toHaveLength(1);
  });

  it("reports a date the restaurant has just released, even if it could not be opened at once", () => {
    const a = look(emptyMemory("s"), 1, ["2027-01-08"], []);
    const b = look(a.memory, 2, ["2027-01-08"], [], ["2027-01-09"]);
    expect(news(look(b.memory, 3, ["2027-01-09"], ["2027-01-09 19:00"]))).toEqual(["2027-01-09 19:00"]);
  });

  it("does not call old tables new when an unopened date is first opened, or one enters the look-ahead", () => {
    const a = look(emptyMemory("s"), 1, ["2027-01-08"], [], ["2027-01-15"], "2027-01-20");
    const b = look(a.memory, 2, ["2027-01-08"], [], [], "2027-01-21"); // a look that said nothing about the 15th
    expect(look(b.memory, 3, ["2027-01-15"], ["2027-01-15 19:00"], [], "2027-01-22").fresh).toHaveLength(0);
    expect(look(a.memory, 2, ["2027-01-21"], ["2027-01-21 19:00"], [], "2027-01-21").fresh).toHaveLength(0);
  });

  it("opens just-freed and just-released dates before ones already known to have tables", () => {
    const m = look(emptyMemory("s"), 1, ["2027-01-08", "2027-01-09"], ["2027-01-08 19:00"], ["2027-01-10"]).memory;
    const p = datePriority(m);
    expect(["2027-01-08", "2027-01-10", "2027-01-09", "2027-01-11"].sort((x, y) => p(x) - p(y) || x.localeCompare(y)))
      .toEqual(["2027-01-09", "2027-01-11", "2027-01-10", "2027-01-08"]);
  });

  it("makes a date with tables only at other hours wait its turn", () => {
    const m = observe(emptyMemory("s"), { readDates: ["2027-01-08"], soldOutDates: [], unopenedDates: ["2027-01-15"], horizon: "2027-02-01", slots: [] }, T, 1).memory;
    const p = datePriority(m);
    expect(p("2027-01-08")).toBeGreaterThan(p("2027-01-15"));
  });

  it("forgets past dates", () => {
    const m = look(emptyMemory("s"), 1, ["2027-01-02"], ["2027-01-02 19:00"]).memory;
    expect(observe(m, { readDates: [], soldOutDates: [], unopenedDates: [], horizon: "2027-02-02", slots: [] }, "2027-01-03", 2).memory.dates).toEqual({});
  });
});

// ── Whole rounds against fake platforms ──────────────────────────────────────

const json = (d: unknown, status = 200) => new Response(JSON.stringify(d), { status });
const FRIDAY = (() => { let d = addDays(nyDateString(), 3); while (weekdayName(d) !== "friday") d = addDays(d, 1); return d; })();
const saved = { ...process.env };
let kv: FakeKV;
let tables: Record<number, string[]>; // Resy venue → times on FRIDAY
let srTimes: string[];
let srBadStart: string;
let resyDown: boolean;
let ntfyDown: boolean;
let pushes: Array<{ url: string; title: string; body: string; click: string }>;
let resyCalls: number[];
let booked: number;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(`${nyDateString()}T17:00:00Z`) });
  process.env.APP_PASSWORD = "correct horse battery";
  setRedisForTests((kv = new FakeKV()));
  _resetResyPace();
  _resetPushDedupe();
  tables = {}; srTimes = []; srBadStart = ""; resyDown = false; ntfyDown = false; pushes = []; resyCalls = []; booked = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: { body?: string; headers?: Record<string, string> }) => {
    const u = new URL(String(input));
    if (u.host === "ntfy.sh") {
      if (ntfyDown) return new Response("", { status: 500 });
      pushes.push({ url: u.pathname, title: init!.headers!.Title, body: init!.body!, click: init!.headers!.Click });
      return json({});
    }
    if (u.pathname.includes("/book") || u.pathname.includes("/details")) booked++;
    if (u.pathname === "/4/venue/calendar") {
      const id = Number(u.searchParams.get("venue_id"));
      resyCalls.push(id);
      if (resyDown) return new Response("<html>denied</html>", { status: 500 });
      return json({ last_calendar_day: addDays(FRIDAY, 7), scheduled: [{ date: FRIDAY, inventory: { reservation: tables[id]?.length ? "available" : "sold-out" } }] });
    }
    if (u.pathname === "/4/find") {
      const b = JSON.parse(init!.body!);
      return json({ results: { venues: [{ slots: (b.day === FRIDAY ? tables[b.venue_id] ?? [] : []).map((t) => ({ date: { start: `${b.day} ${t}:00` }, config: { token: "x", type: "D" } })) }] } });
    }
    if (u.host === "www.sevenrooms.com") {
      const [m, d, y] = u.searchParams.get("start_date")!.split("-");
      const start = `${y}-${m}-${d}`;
      // The real endpoint refuses anything but 1 or 3 days.
      if (!["1", "3"].includes(u.searchParams.get("num_days")!)) return json({ msg: "invalid num_days" }, 400);
      if (start === srBadStart) return json({}, 500);
      const inRange = FRIDAY >= start && FRIDAY < addDays(start, Number(u.searchParams.get("num_days")));
      return json({ data: { availability: inRange ? { [FRIDAY]: [{ times: srTimes.map((t) => ({ type: "book", access_persistent_id: "a", time_iso: `${FRIDAY} ${t}:00` })) }] } : {} } });
    }
    return new Response("", { status: 200 });
  }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setRedisForTests(null);
  process.env = { ...saved };
});

const LILIA = 418;
const settings = (over: Record<string, unknown> = {}) => ({
  topic: "eats-test-topic", partySize: 2, restaurantIds: ["lilia"],
  filters: { preferredDays: ["friday"], dayTimeWindows: { friday: { start: "18:00", end: "21:00" } } }, ...over,
});
const watch = async (over: Record<string, unknown> = {}, owner = "garrett") => {
  const p = parseWatchConfig(owner, settings(over));
  if (!p.ok) throw new Error(p.error);
  await saveWatch(p.config);
};
/** Advance past the round lock and run. */
const round = async (minutes = 2) => {
  vi.setSystemTime(Date.now() + minutes * 60_000);
  kv.strings.delete("wolfepack:watch:leader");
  await runWatchRound(0);
};

describe("background rounds", () => {
  it("baselines, then pushes a table that opens, with a booking link, and never books", async () => {
    await watch();
    tables[LILIA] = ["18:30"];
    await round();
    expect(pushes).toHaveLength(0);
    tables[LILIA] = ["18:30", "19:30", "22:45"];
    await round();
    await round();
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toMatchObject({ url: "/eats-test-topic", title: "Lilia: 1 new table for 2" });
    expect(pushes[0].body).toMatch(/7:30 PM/);
    expect(pushes[0].body).not.toMatch(/10:45/); // outside the chosen hours
    expect(pushes[0].click).toContain(`date=${FRIDAY}`);
    expect(booked).toBe(0);
  });

  it("alerts when a sold-out date opens up", async () => {
    await watch();
    await round();
    tables[LILIA] = ["19:00"];
    await round();
    expect(pushes).toHaveLength(1);
  });

  it("does not alert for old tables after Resy was refusing, and asks nothing while paused", async () => {
    await watch();
    tables[LILIA] = ["19:00"];
    await round();
    resyDown = true;
    await round();
    expect(monitoringPausedUntil()).not.toBeNull();
    const asked = resyCalls.length;
    resyDown = false;
    await round();
    expect(resyCalls).toHaveLength(asked);
    await round(15);
    expect(resyCalls.length).toBeGreaterThan(asked);
    expect(pushes).toHaveLength(0);
  });

  it("tries again next round when the push could not be delivered", async () => {
    await watch();
    await round();
    tables[LILIA] = ["19:00"];
    ntfyDown = true;
    await round();
    ntfyDown = false;
    await round();
    expect(pushes).toHaveLength(1);
  });

  it("starts a new baseline when party size or times change", async () => {
    await watch();
    await round();
    tables[LILIA] = ["19:00"];
    await watch({ partySize: 4 });
    await round();
    expect(pushes).toHaveLength(0);
  });

  it("says nothing about old tables after a long break, or after alerts were off", async () => {
    await watch();
    await round();
    tables[LILIA] = ["19:00"];
    await round(13 * 60);
    expect(pushes).toHaveLength(0);
    expect(resyCalls).toHaveLength(2);
  });

  it("does not repeat a table the open page already pushed", async () => {
    await watch();
    await round();
    tables[LILIA] = ["19:00", "20:00"];
    claimPush("eats-test-topic", { venue: "lilia", partySize: 2, date: FRIDAY, time: "19:00" });
    claimPush("eats-test-topic", { venue: "lilia", partySize: 4, date: FRIDAY, time: "20:00" }); // another party size is another table
    await round();
    expect(pushes).toHaveLength(1);
    expect(pushes[0].body).toMatch(/8:00 PM/);
    expect(pushes[0].body).not.toMatch(/7:00 PM/);
  });

  it("sends nothing and forgets everything when turned off mid-round", async () => {
    await watch();
    await round();
    tables[LILIA] = ["19:00"];
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (...a: Parameters<typeof fetch>) => {
      if (String(a[0]).includes("/4/find")) await removeWatch("garrett");
      return realFetch(...a);
    });
    await round();
    expect(pushes).toHaveLength(0);
    expect(await loadMemory("garrett")).toEqual({});
  });

  it("reuses working Resy cookies instead of fetching new ones every round", async () => {
    await watch();
    await round();
    await round();
    const home = () => vi.mocked(globalThis.fetch).mock.calls.filter(([u]) => new URL(String(u)).host === "resy.com").length;
    const before = home();
    await round();
    expect(home()).toBe(before);
  });

  it("covers SevenRooms restaurants", async () => {
    await watch({ restaurantIds: ["pearlbox"] });
    await round();
    srTimes = ["20:00"];
    await round();
    expect(pushes).toHaveLength(1);
    expect(pushes[0].click).toContain("sevenrooms.com");
  });

  it("still alerts for SevenRooms dates it could read when another chunk fails", async () => {
    await watch({ restaurantIds: ["pearlbox"] });
    srBadStart = addDays(nyDateString(), 12);
    if (FRIDAY >= srBadStart) srBadStart = nyDateString();
    await round();
    srTimes = ["20:00"];
    await round();
    expect(pushes).toHaveLength(1);
  });

  it("does not announce old SevenRooms tables on dates it could not read before", async () => {
    await watch({ restaurantIds: ["pearlbox"] });
    srTimes = ["20:00"];
    for (let i = 0; i < 15; i += 3) if (FRIDAY >= addDays(nyDateString(), i)) srBadStart = addDays(nyDateString(), i);
    await round();
    srBadStart = "";
    await round();
    expect(pushes).toHaveLength(0);
  });

  it("checks at most five Resy restaurants a round, longest-waiting first", async () => {
    await watch({ restaurantIds: ["lilia", "misi", "carbone", "torrisi", "claud", "pastis", "lartusi"] });
    await round();
    expect(new Set(resyCalls).size).toBe(5);
    await round();
    expect(new Set(resyCalls).size).toBe(7);
  });

  it("two server processes do not both run a round", async () => {
    await watch();
    await Promise.all([runWatchRound(0), runWatchRound(0)]);
    expect(resyCalls).toHaveLength(1);
  });

  it("rests between 2 and 7 AM in New York", async () => {
    await watch();
    vi.setSystemTime(new Date(`${nyDateString()}T09:00:00Z`));
    await round();
    expect(resyCalls).toHaveLength(0);
  });
});

describe("/api/watch", () => {
  const call = async (method: "GET" | "PUT" | "PATCH" | "DELETE" | "POST", body?: unknown, user = "Garrett") => {
    const cfg = getAuthConfig();
    if (!cfg.ok) throw new Error("auth");
    const route = await import("../app/api/watch/route");
    const res = await route[method](new Request("https://app.example.com/api/watch", {
      method, headers: { host: "app.example.com", cookie: `${SESSION_COOKIE}=${issueSessionToken(user, cfg)}`, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }));
    return { status: res.status, body: await res.json() };
  };

  it("turns on, reports what is and is not covered, and turns off, per person", async () => {
    expect((await call("GET")).body.enabled).toBe(false);
    const on = await call("PUT", settings({ restaurantIds: ["lilia", "pearlbox", "don-angie", "made-up"] }));
    expect(on.body).toMatchObject({ enabled: true, resy: { watching: 1, checked: 0 }, sevenrooms: { watching: 1 }, unsupported: ["Don Angie"] });
    await round();
    expect((await call("GET")).body.resy.checked).toBe(1);
    expect((await call("GET", undefined, "Someone")).body.enabled).toBe(false);
    await call("DELETE", undefined, "Someone");
    expect(await listWatches()).toHaveLength(1);
    await call("DELETE");
    expect(await listWatches()).toHaveLength(0);
  });

  it("a change on one device leaves everything else alone", async () => {
    await call("PUT", settings({ partySize: 4, restaurantIds: ["lilia", "misi"] }));
    await call("PATCH", { addRestaurants: ["carbone"], removeRestaurants: ["misi"] });
    expect(await getWatch("garrett")).toMatchObject({ topic: "eats-test-topic", partySize: 4, restaurantIds: ["lilia", "carbone"], filters: { preferredDays: ["friday"] } });
    await call("PATCH", { filters: { preferredDays: ["friday", "saturday"] } });
    expect(await getWatch("garrett")).toMatchObject({ partySize: 4, filters: { preferredDays: ["friday", "saturday"], dayTimeWindows: { friday: { start: "18:00", end: "21:00" } } } });
    expect((await call("PATCH", { topic: "x" })).status).toBe(400);
  });

  it("a late save after turning off does not turn alerts back on", async () => {
    await call("PUT", settings());
    await call("DELETE");
    expect((await call("PATCH", { partySize: 4 })).body.enabled).toBe(false);
    expect(await listWatches()).toHaveLength(0);
  });

  it("refuses missing or guessable topics and bad input", async () => {
    for (const bad of [{ topic: "" }, { topic: "eats" }, { topic: "has space here" }, { partySize: 99 }, { restaurantIds: "all" }]) {
      expect((await call("PUT", settings(bad))).status, JSON.stringify(bad)).toBe(400);
    }
    expect(await listWatches()).toHaveLength(0);
  });

  it("sends a test push and says when it did not go out", async () => {
    expect((await call("POST", { topic: "eats-test-topic" })).body.sent).toBe(true);
    ntfyDown = true;
    expect((await call("POST", { topic: "eats-test-topic" })).status).toBe(502);
  });
});

describe("what a device saves", () => {
  const base = { topic: "t", partySize: 2, restaurantIds: ["a", "b"], filters: { preferredDays: ["friday"], dayTimeWindows: { friday: { start: "18:00", end: "21:00" } }, blackoutDates: [{ date: "2027-01-01" }] } };
  it("is only the difference, ignoring things that do not affect alerts", () => {
    expect(diffWatchSettings(base, { ...base, filters: { ...base.filters, dayTimeWindows: { ...base.filters.dayTimeWindows, monday: { start: "12:00", end: "13:00" } } } })).toBeNull();
    expect(diffWatchSettings(base, { ...base, partySize: 3, restaurantIds: ["b", "c"] })).toEqual({ partySize: 3, addRestaurants: ["c"], removeRestaurants: ["a"] });
  });
});
