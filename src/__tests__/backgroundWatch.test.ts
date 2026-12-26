import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeKV } from "./helpers/fakeKv";
import { getAuthConfig, issueSessionToken, sealSecret, SESSION_COOKIE } from "@/lib/auth";
import { loadDropRecords, noteWindow, observedDropTime, roundTimeIn } from "@/lib/dropLog";
import { _resetPushDedupe, claimPush } from "@/lib/pushDedupe";
import { diffWatchSettings, mergeWatchChanges } from "@/lib/watchSettings";
import { _resetWatchState, runWatchRound } from "@/lib/backgroundWatch";
import { _resetResyCaches } from "@/lib/resyBooking";
import { addBookings, getBookingList, removeBookings, startBooking, stopBooking } from "@/lib/bookingList";
import { accountKeyFor, bookingLock } from "@/lib/bookingLock";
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

describe("timing releases", () => {
  const MIN = 60_000;
  const nine = Date.parse("2026-12-28T14:00:00Z"); // 9:00 AM New York
  it("counts only a window that grew by one day between two close checks", () => {
    const a = noteWindow(undefined, "2027-01-10", nine - 5 * MIN);
    expect(noteWindow(a, "2027-01-11", nine + 4 * MIN).drops).toHaveLength(1);
    expect(noteWindow(a, "2027-01-13", nine + 4 * MIN).drops).toHaveLength(0);
    expect(noteWindow(a, "2027-01-11", nine + 5 * 60 * MIN).drops).toHaveLength(0);
    // The last day selling out and coming back is not a release.
    const back = noteWindow(noteWindow(a, "2027-01-09", nine), "2027-01-10", nine + 4 * MIN);
    expect(back).toMatchObject({ end: "2027-01-10", drops: [] });
  });
  it("names a time only when exactly one round time fits, and only when days agree", () => {
    const drop = (from: number, to: number) => ({ date: "x", after: nine + from * MIN, before: nine + to * MIN });
    expect(roundTimeIn(drop(-5, 4))).toBe("09:00");
    expect(roundTimeIn(drop(3, 15))).toBeNull();
    expect(roundTimeIn(drop(-5, 36))).toBeNull();
    const rec = (...drops: ReturnType<typeof drop>[]) => ({ end: "", at: 0, drops });
    expect(observedDropTime(rec(drop(-5, 4), drop(-2, 9), drop(25, 33)))).toEqual({ time: "09:00", seen: 2, of: 3 });
    expect(observedDropTime(rec(drop(-5, 4), drop(25, 33)))).toBeNull();
  });
});

// ── Whole rounds against fake platforms ──────────────────────────────────────

const json = (d: unknown, status = 200) => new Response(JSON.stringify(d), { status });
const FRIDAY = (() => { let d = addDays(nyDateString(), 3); while (weekdayName(d) !== "friday") d = addDays(d, 1); return d; })();
const saved = { ...process.env };
let kv: FakeKV;
let tables: Record<number, string[]>; // Resy venue → times on FRIDAY
let srTimes: string[];
let lastDay: string;
let srBadStart: string;
let resyDown: boolean;
let ntfyDown: boolean;
let pushes: Array<{ url: string; title: string; body: string; click: string }>;
let resyCalls: number[];
let booked: number;
let bookCalls: string[];
let held: Array<Record<string, unknown>>;
let userStatus: number;
let reservationsDown: boolean;
let noCard: boolean;
let bookReply: () => Response | null;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(`${nyDateString()}T17:00:00Z`) });
  process.env.APP_PASSWORD = "correct horse battery";
  setRedisForTests((kv = new FakeKV()));
  _resetResyPace();
  _resetPushDedupe();
  _resetWatchState();
  _resetResyCaches();
  bookCalls = []; held = []; userStatus = 200; reservationsDown = false; noCard = false; bookReply = () => null;
  tables = {}; srTimes = []; srBadStart = ""; lastDay = ""; resyDown = false; ntfyDown = false; pushes = []; resyCalls = []; booked = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: { body?: string; headers?: Record<string, string> }) => {
    const u = new URL(String(input));
    if (u.host === "ntfy.sh") {
      if (ntfyDown) return new Response("", { status: 500 });
      pushes.push({ url: u.pathname, title: init!.headers!.Title, body: init!.body!, click: init!.headers!.Click });
      return json({});
    }
    if (u.pathname.includes("/book") || u.pathname.includes("/details")) booked++;
    if (u.pathname === "/2/user") return userStatus === 200 ? json({ id: 7, ...(noCard ? {} : { payment_method_id: 42 }), em_address: "g@example.com" }) : new Response("", { status: userStatus });
    if (u.pathname === "/3/user/reservations") return reservationsDown ? new Response("", { status: 503 }) : json({ reservations: held });
    if (u.pathname === "/3/details") return json({ book_token: { value: `bt|${JSON.parse(init!.body!).config_id}` } });
    if (u.pathname === "/3/book") {
      const token = new URLSearchParams(init!.body!).get("book_token")!;
      bookCalls.push(token);
      const refusal = bookReply();
      if (refusal) return refusal;
      const [, , venue, day, time] = token.split("|");
      held.push({ venue: { id: { resy: Number(venue) }, name: "X" }, day, time_slot: `${time}:00` });
      return json({ reservation_id: bookCalls.length, resy_token: "r" });
    }
    if (u.pathname === "/4/venue/calendar") {
      const id = Number(u.searchParams.get("venue_id"));
      resyCalls.push(id);
      if (resyDown) return new Response("<html>denied</html>", { status: 500 });
      return json({ last_calendar_day: lastDay || addDays(FRIDAY, 7), scheduled: [{ date: FRIDAY, inventory: { reservation: tables[id]?.length ? "available" : "sold-out" } }] });
    }
    if (u.pathname === "/4/find") {
      const b = JSON.parse(init!.body!);
      return json({ results: { venues: [{ slots: (b.day === FRIDAY ? tables[b.venue_id] ?? [] : []).map((t) => ({ date: { start: `${b.day} ${t}:00` }, config: { token: `c|${b.venue_id}|${b.day}|${t}`, type: "D" } })) }] } });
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

  it("learns when a restaurant releases a new date, across restarts and quietly otherwise", async () => {
    await watch();
    const at = (iso: string) => { vi.setSystemTime(new Date(iso)); kv.strings.delete("wolfepack:watch:leader"); _resetWatchState(); return runWatchRound(0); };
    lastDay = "2027-01-10";
    await at("2026-12-28T14:50:00Z"); // 9:50 AM New York
    await at("2026-12-28T14:58:00Z");
    lastDay = "2027-01-11";
    await at("2026-12-28T15:07:00Z");
    const record = (await loadDropRecords()).lilia;
    expect(record.drops).toHaveLength(1);
    expect(observedDropTime(record)).toEqual({ time: "10:00", seen: 1, of: 1 });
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

describe("booking with the page closed", () => {
  const MISI = 3015;
  const bookFor = (ids: string[], owner = "garrett") => startBooking(owner, sealSecret("resy-tok-secret"), ids);
  const listed = async () => (await getBookingList("garrett"))?.restaurantIds;

  it("books the first table inside the chosen hours, once, says so, and then leaves that restaurant alone", async () => {
    await watch();
    await bookFor(["lilia"]);
    tables[LILIA] = ["22:45", "19:30", "18:15"];
    await round();
    expect(bookCalls).toEqual([`bt|c|${LILIA}|${FRIDAY}|18:15`]);
    expect(pushes.map((p) => p.title)).toEqual(["Booked: Lilia"]);
    expect(pushes[0].body).toMatch(/6:15 PM for 2/);
    expect(await listed()).toEqual([]);
    await round();
    await round();
    expect(bookCalls).toHaveLength(1);
    expect(JSON.stringify([...kv.hashes.values()].map((h) => [...h.values()]))).not.toContain("resy-tok-secret");
  });

  it("books nothing outside the hours, for other restaurants, or when booking is not switched on", async () => {
    await watch({ restaurantIds: ["lilia", "misi"] });
    tables[LILIA] = ["19:00"];
    tables[MISI] = ["19:00"];
    await round();
    expect(bookCalls).toHaveLength(0);
    await bookFor(["lilia"]);
    tables[LILIA] = ["22:45"];
    await round();
    await round();
    expect(bookCalls).toHaveLength(0);
    expect(await listed()).toEqual(["lilia"]);
  });

  it("books nothing when your reservations cannot be read or you already have dinner that night", async () => {
    await watch();
    await bookFor(["lilia"]);
    tables[LILIA] = ["19:00"];
    reservationsDown = true;
    await round();
    reservationsDown = false;
    held = [{ venue: { id: { resy: 999 }, name: "Elsewhere" }, day: FRIDAY, time_slot: "20:00:00" }];
    await round();
    expect(bookCalls).toHaveLength(0);
    expect(await listed()).toEqual(["lilia"]);
  });

  it("stops for a restaurant you already hold a table at", async () => {
    await watch();
    await bookFor(["lilia"]);
    tables[LILIA] = ["19:00"];
    held = [{ venue: { id: { resy: LILIA }, name: "Lilia" }, day: addDays(FRIDAY, 7), time_slot: "19:00:00" }];
    await round();
    expect(bookCalls).toHaveLength(0);
    expect(await listed()).toEqual([]);
    expect(pushes[0].title).toBe("Auto-book done: Lilia");
  });

  it("after an unclear answer books nothing else that round and asks you to check Resy", async () => {
    await watch({ restaurantIds: ["lilia", "misi"] });
    await bookFor(["lilia", "misi"]);
    tables[LILIA] = ["19:00"];
    tables[MISI] = ["19:00"];
    bookReply = () => new Response("", { status: 502 });
    await round();
    expect(bookCalls).toHaveLength(1);
    expect(pushes.filter((p) => p.title.startsWith("Check Resy now"))).toHaveLength(1);
    expect((await listed())!).toHaveLength(1);
    // The other restaurant must not take the same evening afterwards either.
    bookReply = () => null;
    await round();
    expect(bookCalls).toHaveLength(1);
  });

  it("switches booking off and says so when Resy no longer accepts the login", async () => {
    await watch();
    await bookFor(["lilia"]);
    tables[LILIA] = ["19:00"];
    userStatus = 419;
    await round();
    expect(bookCalls).toHaveLength(0);
    expect(await getBookingList("garrett")).toBeNull();
    expect(pushes[0].title).toMatch(/reconnect Resy/);
    await round();
    expect(pushes).toHaveLength(1);
  });

  it("keeps booking on through a passing Resy error, and gives up on a restaurant after three refusals", async () => {
    await watch();
    await bookFor(["lilia"]);
    tables[LILIA] = ["19:00"];
    userStatus = 500;
    await round();
    expect(await listed()).toEqual(["lilia"]);
    userStatus = 200;
    bookReply = () => json({ message: "taken" }, 412);
    await round();
    await round();
    expect(await listed()).toEqual(["lilia"]);
    await round();
    expect(bookCalls).toHaveLength(3);
    expect(await listed()).toEqual([]);
    expect(pushes.at(-1)!.title).toBe("Could not book Lilia");
  });

  it("does not send the booking if it is switched off while the table is being held", async () => {
    await watch();
    await bookFor(["lilia"]);
    tables[LILIA] = ["19:00"];
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (...a: Parameters<typeof fetch>) => {
      const res = await realFetch(...a);
      if (String(a[0]).includes("/3/details")) await stopBooking("garrett");
      return res;
    });
    await round();
    expect(bookCalls).toHaveLength(0);
    // ...and the evening is not left locked for later.
    vi.stubGlobal("fetch", realFetch);
    await bookFor(["lilia"]);
    await round();
    expect(bookCalls).toHaveLength(1);
  });

  it("does not send the booking if the party size changes meanwhile", async () => {
    await watch();
    await bookFor(["lilia"]);
    tables[LILIA] = ["19:00"];
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (...a: Parameters<typeof fetch>) => {
      if (String(a[0]).includes("/3/details")) await watch({ partySize: 4 });
      return realFetch(...a);
    });
    await round();
    expect(bookCalls).toHaveLength(0);
  });

  it("keeps the 'Booked' message until ntfy takes it", async () => {
    await watch();
    await bookFor(["lilia"]);
    tables[LILIA] = ["19:00"];
    ntfyDown = true;
    await round();
    expect(bookCalls).toHaveLength(1);
    expect(pushes).toHaveLength(0);
    ntfyDown = false;
    await round();
    await round();
    expect(pushes.filter((p) => p.title === "Booked: Lilia")).toHaveLength(1);
  });

  it("only counts refusals in a row, and not our own date lock", async () => {
    await watch();
    await bookFor(["lilia"]);
    bookReply = () => json({ message: "taken" }, 412);
    for (let i = 0; i < 4; i++) {
      tables[LILIA] = ["19:00"];
      await round();
      tables[LILIA] = [];
      await round();
    }
    expect(bookCalls).toHaveLength(4);
    expect(await listed()).toEqual(["lilia"]);
    const other = bookingLock(accountKeyFor("id:7"));
    expect((await other.acquire(FRIDAY)).ok).toBe(true);
    tables[LILIA] = ["19:00"];
    for (let i = 0; i < 4; i++) await round();
    expect(bookCalls).toHaveLength(4);
    expect(await listed()).toEqual(["lilia"]);
  });

  it("says so when the Resy account has no card", async () => {
    await watch();
    await bookFor(["lilia"]);
    tables[LILIA] = ["19:00"];
    noCard = true;
    await round();
    expect(bookCalls).toHaveLength(0);
    expect(await getBookingList("garrett")).toBeNull();
    expect(pushes[0].title).toMatch(/no card/);
  });

  it("changes to one restaurant never bring back another, or switch booking on", async () => {
    await bookFor(["lilia", "misi"]);
    await Promise.all([removeBookings("garrett", ["lilia"]), addBookings("garrett", ["carbone"])]);
    expect(await listed()).toEqual(["carbone", "misi"]);
    await stopBooking("garrett");
    await addBookings("garrett", ["lilia"]);
    expect(await getBookingList("garrett")).toBeNull();
    await bookFor(["misi"]);
    expect(await listed()).toEqual(["misi"]);
  });

  it("looks at auto-book restaurants every round while the others take turns", async () => {
    await watch({ restaurantIds: ["lilia", "misi", "carbone", "torrisi", "claud", "pastis", "lartusi", "cote"] });
    await bookFor(["lilia"]);
    await round();
    await round();
    await round();
    expect(resyCalls.filter((id) => id === LILIA)).toHaveLength(3);
    expect(Math.max(...[MISI, 6194].map((v) => resyCalls.filter((id) => id === v).length))).toBeLessThan(3);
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

  const booking = (restaurantIds: string[], authToken: string | undefined = "resy-tok-secret") => ({ booking: { authToken, restaurantIds } });
  const stored = () => JSON.stringify([...kv.hashes.values()].map((h) => [...h.values()]));

  it("switches booking on together with the settings it was confirmed with, and never returns the login", async () => {
    await call("PUT", settings({ partySize: 4, restaurantIds: ["pearlbox"] }));
    userStatus = 419;
    expect((await call("PUT", { ...settings(), ...booking(["lilia"]) })).status).toBe(400);
    userStatus = 200;
    expect((await call("PUT", { ...settings(), booking: { restaurantIds: ["lilia"] } })).status).toBe(400);
    expect((await call("PUT", { ...settings({ filters: { preferredDays: [] } }), ...booking(["lilia"]) })).body.error).toMatch(/days/);
    // A refused switch-on changed nothing.
    expect(await getWatch("garrett")).toMatchObject({ partySize: 4, restaurantIds: ["pearlbox"] });
    expect(await getBookingList("garrett")).toBeNull();

    const on = await call("PUT", { ...settings({ partySize: 2, restaurantIds: ["pearlbox"] }), ...booking(["lilia", "pearlbox", "nope"]) });
    expect(on.body.booking).toEqual({ restaurantIds: ["lilia"] });
    // Booked with what was confirmed, and really watched.
    expect(await getWatch("garrett")).toMatchObject({ partySize: 2, restaurantIds: ["pearlbox", "lilia"] });
    expect(JSON.stringify(on.body) + JSON.stringify((await call("GET")).body)).not.toContain("resy-tok");
    expect(stored()).not.toContain("resy-tok-secret");
    expect((await call("GET", undefined, "Someone")).body.booking).toBeUndefined();
  });

  it("adds and removes single restaurants, and switching off is final", async () => {
    await call("PUT", { ...settings(), ...booking(["lilia"]) });
    expect((await call("PATCH", { addBooking: ["misi"] })).body.booking).toEqual({ restaurantIds: ["lilia", "misi"] });
    expect((await getWatch("garrett"))!.restaurantIds).toContain("misi");
    expect((await call("PATCH", { removeBooking: ["lilia"] })).body.booking).toEqual({ restaurantIds: ["misi"] });
    // Alert settings saved without a booking part leave it alone; no longer watching a place stops booking it.
    await call("PUT", settings({ restaurantIds: ["lilia", "misi"] }));
    expect((await call("PATCH", { removeRestaurants: ["misi"] })).body.booking).toEqual({ restaurantIds: [] });
    expect((await call("PATCH", { stopBooking: true })).body.booking).toBeNull();
    expect((await call("PATCH", { addBooking: ["lilia"] })).status).toBe(409);
    expect((await call("PATCH", { partySize: 3 })).body.booking).toBeNull();
    await call("PUT", { ...settings(), ...booking(["lilia"]) });
    await call("DELETE");
    expect(await getBookingList("garrett")).toBeNull();
  });

  it("overlapping changes all count, in the order they arrived", async () => {
    await call("PUT", { ...settings({ partySize: 4, restaurantIds: ["lilia"] }), ...booking(["lilia"]) });
    for (let i = 0; i < 5; i++) {
      await call("PATCH", { partySize: 4 });
      await Promise.all([call("PATCH", { partySize: 2 }), call("PATCH", { addBooking: ["misi"] }), call("PATCH", { filters: { blackoutDates: [{ date: FRIDAY }] } }), call("PATCH", { removeBooking: ["misi"] })]);
      expect(await getWatch("garrett")).toMatchObject({ partySize: 2, filters: { blackoutDates: [{ date: FRIDAY }], preferredDays: ["friday"] } });
      expect((await getBookingList("garrett"))!.restaurantIds).toEqual(["lilia"]);
    }
    // Disconnecting Resy while switching on is still checking the login leaves booking off.
    await Promise.all([call("PUT", { ...settings(), ...booking(["lilia"]) }), call("PATCH", { stopBooking: true })]);
    expect(await getBookingList("garrett")).toBeNull();
  });

  it("keeps watching a restaurant it books, even if a device that does not monitor it saves its settings", async () => {
    await call("PUT", { ...settings(), ...booking(["lilia"]) });
    await call("PUT", settings({ restaurantIds: ["misi"] }));
    expect((await getWatch("garrett"))!.restaurantIds.sort()).toEqual(["lilia", "misi"]);
  });

  it("stopping is accepted when there is no storage at all", async () => {
    setRedisForTests(null);
    expect((await call("PATCH", { stopBooking: true })).status).toBe(200);
    expect((await call("PATCH", { partySize: 3 })).status).toBe(503);
  });

  it("refuses a ninth restaurant instead of dropping one", async () => {
    const eight = ["lilia", "misi", "carbone", "torrisi", "claud", "pastis", "lartusi", "cote"];
    expect((await call("PUT", { ...settings(), ...booking([...eight, "bungalow"]) })).status).toBe(400);
    expect((await call("PUT", { ...settings(), ...booking(eight) })).status).toBe(200);
    expect((await call("PATCH", { addBooking: ["bungalow"] })).body.error).toMatch(/up to 8/);
  });

  it("an open page cannot book while the server does", async () => {
    await call("PUT", { ...settings(), ...booking([]) });
    tables[LILIA] = ["19:00"];
    const cfg = getAuthConfig();
    if (!cfg.ok) throw new Error("auth");
    const { POST } = await import("../app/api/resy-monitor/route");
    const res = await POST(new Request("https://app.example.com/api/resy-monitor", {
      method: "POST",
      headers: { host: "app.example.com", cookie: `${SESSION_COOKIE}=${issueSessionToken("Garrett", cfg)}`, "content-type": "application/json" },
      body: JSON.stringify({ clientId: "page", authToken: "tok", restaurantIds: ["lilia"], autoBookIds: ["lilia"], partySize: 2, autoBookFilters: settings().filters }),
    }));
    expect(await res.text()).toMatch(/the server is booking for you/);
    expect(bookCalls).toHaveLength(0);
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

  it("a newer change takes over an unfinished one", () => {
    expect(mergeWatchChanges({ partySize: 3, filters: { preferredDays: ["friday"] }, addRestaurants: ["a", "b"] }, { partySize: 4, filters: { blackoutDates: [] }, removeRestaurants: ["a"] }))
      .toEqual({ partySize: 4, filters: { preferredDays: ["friday"], blackoutDates: [] }, addRestaurants: ["b"], removeRestaurants: ["a"] });
    expect(mergeWatchChanges(null, { partySize: 2 })).toEqual({ partySize: 2 });
  });
});
