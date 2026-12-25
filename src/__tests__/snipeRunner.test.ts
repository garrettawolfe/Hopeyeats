import { describe, it, expect } from "vitest";
import { runSnipe, type SnipeDeps, type SnipeParams, type SnipeTarget } from "@/lib/snipeRunner";
import type { AvailabilitySlot, FindResult } from "@/lib/resyApi";
import type { ExistingReservation } from "@/lib/resyBooking";

const target: SnipeTarget = { id: "lilia", name: "Lilia", resyVenueId: 418, resyUrl: "https://resy.com/cities/new-york-ny/venues/lilia" };
const other: SnipeTarget = { id: "misi", name: "Misi", resyVenueId: 3015, resyUrl: "https://resy.com/cities/new-york-ny/venues/misi" };

function slot(venueId: number, date: string, time: string): AvailabilitySlot {
  return {
    id: `${venueId}-${date}-${time}`, venueId, venueName: "x", date, time, dateTime: `${date} ${time}:00`,
    tableType: "Dining Room", minParty: 2, maxParty: 2, configToken: `tok-${venueId}-${date}-${time}`, resyUrl: "",
  };
}

const OK_EMPTY: FindResult = { ok: true, data: { results: { venues: [] } } };

interface World {
  /** slots returned per poll round (index = round, last entry repeats); null = use findResult */
  rounds: AvailabilitySlot[][];
  findResult?: FindResult;
  reservations: ExistingReservation[];
  reservationsKnown: boolean;
  detailsFail: Set<string>;
  bookOutcome: (bookToken: string) => { success: boolean; uncertain?: boolean; error?: string; reservationId?: string };
  calls: { find: number; details: string[]; book: string[]; reservations: number };
  clock: number;
  cancelled: boolean;
  settled: string[];
}

function makeWorld(partial: Partial<World> = {}): World {
  return {
    rounds: [[]],
    reservations: [],
    reservationsKnown: true,
    detailsFail: new Set(),
    bookOutcome: () => ({ success: true, reservationId: "R1" }),
    calls: { find: 0, details: [], book: [], reservations: 0 },
    clock: 1_000_000,
    cancelled: false,
    settled: [],
    ...partial,
  };
}

function depsFor(w: World, pairCount = 1): SnipeDeps {
  return {
    find: async () => {
      w.calls.find++;
      return w.findResult ?? OK_EMPTY;
    },
    parse: (_result, t) => {
      const round = Math.floor((w.calls.find - 1) / pairCount);
      const list = w.rounds[Math.min(round, w.rounds.length - 1)];
      return list.filter((s) => s.venueId === t.resyVenueId);
    },
    details: async (_token, configToken) => {
      w.calls.details.push(configToken);
      return w.detailsFail.has(configToken) ? { error: "slot locked" } : { bookToken: `book:${configToken}` };
    },
    book: async (_token, bookToken) => {
      w.calls.book.push(bookToken);
      return w.bookOutcome(bookToken);
    },
    reservations: async () => {
      w.calls.reservations++;
      return { reservations: w.reservations, known: w.reservationsKnown };
    },
    now: () => w.clock,
    sleep: async (ms) => {
      w.clock += ms;
    },
    shouldAbort: async () => w.cancelled,
    claimDate: async () => true,
    settleDate: async (date, outcome) => {
      w.settled.push(`${date}:${outcome}`);
    },
  };
}

function params(w: World, overrides: Partial<SnipeParams> = {}): SnipeParams {
  return {
    targets: [target],
    dates: ["2026-02-13"],
    preferredTimes: ["19:00", "19:30"],
    timeRadius: 30,
    partySize: 2,
    authToken: "tok",
    paymentMethodId: 77,
    startAtMs: w.clock,
    deadlineMs: w.clock + 10_000,
    ...overrides,
  };
}

// The parse fake keys off the find result, so make find return a venue entry.
const FOUND: FindResult = { ok: true, data: { results: { venues: [{ venue: { id: { resy: 1 }, name: "x" }, slots: [] }] } } };

describe("runSnipe", () => {
  it("books the slot closest to a requested time, once, and stops", async () => {
    const w = makeWorld({ findResult: FOUND, rounds: [[slot(418, "2026-02-13", "21:00"), slot(418, "2026-02-13", "19:15"), slot(418, "2026-02-13", "19:30")]] });
    const out = await runSnipe(params(w), depsFor(w));
    expect(out.booked).toBe(true);
    expect(out.booking).toMatchObject({ restaurantId: "lilia", date: "2026-02-13", time: "19:30" });
    expect(w.calls.book).toHaveLength(1);
    expect(w.calls.book[0]).toBe("book:tok-418-2026-02-13-19:30");
  });

  it("never books outside the requested times, and says so", async () => {
    const w = makeWorld({ findResult: FOUND, rounds: [[slot(418, "2026-02-13", "17:00"), slot(418, "2026-02-13", "22:30")]] });
    const out = await runSnipe(params(w), depsFor(w));
    expect(out.booked).toBe(false);
    expect(w.calls.details).toHaveLength(0);
    expect(w.calls.book).toHaveLength(0);
    expect(out.summary).toMatch(/none within your times/);
  });

  it("does not run at all without requested times", async () => {
    const w = makeWorld({ findResult: FOUND, rounds: [[slot(418, "2026-02-13", "19:00")]] });
    const out = await runSnipe(params(w, { preferredTimes: [] }), depsFor(w));
    expect(out.booked).toBe(false);
    expect(w.calls.find).toBe(0);
    expect(w.calls.book).toHaveLength(0);
  });

  it("waits for the drop before the first poll", async () => {
    const w = makeWorld({ findResult: FOUND, rounds: [[slot(418, "2026-02-13", "19:00")]] });
    const start = w.clock + 45_000;
    const d = depsFor(w);
    let firstFindAt = 0;
    const find = d.find;
    d.find = async (...a) => {
      if (!firstFindAt) firstFindAt = w.clock;
      return find(...a);
    };
    await runSnipe(params(w, { startAtMs: start, deadlineMs: start + 5000 }), d);
    expect(firstFindAt).toBeGreaterThanOrEqual(start);
  });

  it("skips when the account already holds that restaurant on that date", async () => {
    const w = makeWorld({
      findResult: FOUND,
      rounds: [[slot(418, "2026-02-13", "19:00")]],
      reservations: [{ reservationId: "x", venue: "Lilia", venueId: 418, date: "2026-02-13", time: "20:00", partySize: 2 }],
    });
    const out = await runSnipe(params(w), depsFor(w));
    expect(out.booked).toBe(false);
    expect(w.calls.find).toBe(0);
    expect(w.calls.book).toHaveLength(0);
    expect(out.summary).toMatch(/already booked/);
  });

  it("skips a dinner slot when another dinner is already booked that night, but allows a different meal period", async () => {
    const dinnerElsewhere: ExistingReservation = { reservationId: "y", venue: "Carbone", venueId: 6194, date: "2026-02-13", time: "20:30", partySize: 2 };
    const w = makeWorld({ findResult: FOUND, rounds: [[slot(418, "2026-02-13", "19:00")]], reservations: [dinnerElsewhere] });
    const out = await runSnipe(params(w), depsFor(w));
    expect(out.booked).toBe(false);
    expect(w.calls.book).toHaveLength(0);

    const w2 = makeWorld({ findResult: FOUND, rounds: [[slot(418, "2026-02-13", "12:30")]], reservations: [dinnerElsewhere] });
    const out2 = await runSnipe(params(w2, { preferredTimes: ["12:30"] }), depsFor(w2));
    expect(out2.booked).toBe(true);
  });

  it("moves to the next acceptable slot when a hold or booking is definitely refused", async () => {
    const w = makeWorld({
      findResult: FOUND,
      rounds: [[slot(418, "2026-02-13", "19:00"), slot(418, "2026-02-13", "19:30")]],
      detailsFail: new Set(["tok-418-2026-02-13-19:00"]),
    });
    const out = await runSnipe(params(w), depsFor(w));
    expect(out.booked).toBe(true);
    expect(out.booking?.time).toBe("19:30");
    expect(w.calls.book).toEqual(["book:tok-418-2026-02-13-19:30"]);
    expect(out.counts.detailsFailed).toBe(1);
  });

  it("after an unclear booking response, checks reservations and treats a landed booking as booked — no second booking", async () => {
    const w = makeWorld({
      findResult: FOUND,
      rounds: [[slot(418, "2026-02-13", "19:00"), slot(418, "2026-02-13", "19:30")]],
      bookOutcome: () => ({ success: false, uncertain: true, error: "timeout" }),
    });
    const d = depsFor(w);
    const base = d.reservations;
    d.reservations = async (t, fresh) => {
      // The first (pre-drop) lookup is empty; after the unclear booking the reservation is there.
      if (w.calls.book.length > 0) {
        w.reservations = [{ reservationId: "R9", venue: "Lilia", venueId: 418, date: "2026-02-13", time: "19:00", partySize: 2 }];
      }
      return base(t, fresh);
    };
    const out = await runSnipe(params(w), d);
    expect(out.booked).toBe(true);
    expect(out.booking).toMatchObject({ time: "19:00", reservationId: "R9" });
    expect(w.calls.book).toHaveLength(1);
  });

  it("after an unclear booking response with unreadable reservations, stops instead of trying another slot", async () => {
    const w = makeWorld({
      findResult: FOUND,
      rounds: [[slot(418, "2026-02-13", "19:00"), slot(418, "2026-02-13", "19:30")]],
      bookOutcome: () => ({ success: false, uncertain: true, error: "timeout" }),
    });
    const d = depsFor(w);
    const base = d.reservations;
    d.reservations = async (t, fresh) => {
      if (w.calls.book.length > 0) w.reservationsKnown = false;
      return base(t, fresh);
    };
    const out = await runSnipe(params(w), d);
    expect(out.booked).toBe(false);
    expect(out.uncertain).toBe(true);
    expect(w.calls.book).toHaveLength(1);
    expect(out.summary).toMatch(/check Resy/i);
  });

  it("after an unclear response it never books a second table, even if the reservation list does not show the first", async () => {
    // Resy's list can lag behind a booking, so "not listed" is not proof.
    let n = 0;
    const w = makeWorld({
      findResult: FOUND,
      rounds: [[slot(418, "2026-02-13", "19:00"), slot(418, "2026-02-13", "19:30")]],
      bookOutcome: () => (n++ === 0 ? { success: false, uncertain: true, error: "502" } : { success: true, reservationId: "R2" }),
    });
    const out = await runSnipe(params(w), depsFor(w));
    expect(out.booked).toBe(false);
    expect(out.uncertain).toBe(true);
    expect(w.calls.book).toHaveLength(1);
  });

  it("does not run at all when existing reservations cannot be read before the drop", async () => {
    const w = makeWorld({ findResult: FOUND, rounds: [[slot(418, "2026-02-13", "19:00")]], reservationsKnown: false });
    const out = await runSnipe(params(w), depsFor(w));
    expect(out.booked).toBe(false);
    expect(w.calls.find).toBe(0);
    expect(w.calls.book).toHaveLength(0);
    expect(out.summary).toMatch(/could not be read/);
    expect(w.calls.reservations).toBeGreaterThanOrEqual(2); // it retried first
  });

  it("re-reads reservations just before booking and stops if the evening was taken meanwhile", async () => {
    const w = makeWorld({ findResult: FOUND, rounds: [[slot(418, "2026-02-13", "19:00")]] });
    const d = depsFor(w);
    const base = d.reservations;
    d.reservations = async (t, fresh) => {
      // Empty at the pre-drop check; by the time a table shows up, another system has booked dinner.
      if (w.calls.find > 0) w.reservations = [{ reservationId: "z", venue: "Misi", venueId: 3015, date: "2026-02-13", time: "20:00", partySize: 2 }];
      return base(t, fresh);
    };
    const out = await runSnipe(params(w), d);
    expect(out.booked).toBe(false);
    expect(w.calls.book).toHaveLength(0);
    expect(out.summary).toMatch(/booked elsewhere/);
  });

  it("stops without booking if reservations become unreadable just before booking", async () => {
    const w = makeWorld({ findResult: FOUND, rounds: [[slot(418, "2026-02-13", "19:00")]] });
    const d = depsFor(w);
    const base = d.reservations;
    d.reservations = async (t, fresh) => {
      if (w.calls.find > 0) w.reservationsKnown = false;
      return base(t, fresh);
    };
    const out = await runSnipe(params(w), d);
    expect(out.booked).toBe(false);
    expect(w.calls.book).toHaveLength(0);
  });

  it("does not book a date another snipe has claimed for the same account", async () => {
    const w = makeWorld({ findResult: FOUND, rounds: [[slot(418, "2026-02-13", "19:00")]] });
    const d = depsFor(w);
    d.claimDate = async () => false;
    const out = await runSnipe(params(w), d);
    expect(out.booked).toBe(false);
    expect(w.calls.book).toHaveLength(0);
    expect(out.summary).toMatch(/another booking for 2026-02-13/);
  });

  it("books after a competing attempt for the same evening is refused", async () => {
    const w = makeWorld({ findResult: FOUND, rounds: [[slot(418, "2026-02-13", "19:00")]] });
    const d = depsFor(w);
    let tries = 0;
    d.claimDate = async () => ++tries > 2;
    expect((await runSnipe(params(w), d)).booked).toBe(true);
    expect(w.calls.book).toHaveLength(1);
    expect(w.settled).toEqual(["2026-02-13:booked"]);
  });

  it("tries a free date when better tables are all on a date someone else is booking", async () => {
    const crowded = ["19:00", "19:15", "19:30"].map((t) => slot(418, "2026-02-13", t));
    const w = makeWorld({ findResult: FOUND, rounds: [[...crowded, slot(418, "2026-02-14", "18:45")]] });
    const d = depsFor(w, 2);
    d.parse = () => w.rounds[0];
    d.claimDate = async (date) => date === "2026-02-14";
    const out = await runSnipe(params(w, { dates: ["2026-02-13", "2026-02-14"] }), d);
    expect(out.booking).toMatchObject({ date: "2026-02-14" });
  });

  it("survives one failed re-read of the reservations", async () => {
    const w = makeWorld({ findResult: FOUND, rounds: [[slot(418, "2026-02-13", "19:00")]] });
    const d = depsFor(w);
    let n = 0;
    d.reservations = async () => ({ reservations: [], known: ![2, 3].includes(++n) });
    expect((await runSnipe(params(w), d)).booked).toBe(true);
    expect(w.calls.book).toHaveLength(1);
  });

  it("checks for cancellation right after the pre-drop wait", async () => {
    const w = makeWorld({ findResult: FOUND, rounds: [[slot(418, "2026-02-13", "19:00")]], cancelled: true });
    const out = await runSnipe(params(w, { startAtMs: w.clock + 30_000, deadlineMs: w.clock + 60_000 }), depsFor(w));
    expect(w.calls.find).toBe(0);
    expect(w.calls.book).toHaveLength(0);
    expect(out.summary).toMatch(/cancelled/);
  });

  it("books at most one table across several restaurants and dates", async () => {
    const w = makeWorld({
      findResult: FOUND,
      rounds: [[slot(418, "2026-02-13", "19:00"), slot(418, "2026-02-14", "19:00"), slot(3015, "2026-02-13", "19:00"), slot(3015, "2026-02-14", "19:00")]],
    });
    const d = depsFor(w, 4);
    d.parse = (_r, t) => w.rounds[0].filter((s) => s.venueId === t.resyVenueId);
    const out = await runSnipe(params(w, { targets: [target, other], dates: ["2026-02-13", "2026-02-14"] }), d);
    expect(out.booked).toBe(true);
    expect(w.calls.book).toHaveLength(1);
  });

  it("reports a block as a block, not as 'no tables'", async () => {
    const w = makeWorld({ findResult: { ok: false, reason: "blocked", status: 403 } });
    const out = await runSnipe(params(w), depsFor(w));
    expect(out.booked).toBe(false);
    expect(out.counts.checksBlocked).toBeGreaterThan(0);
    expect(out.counts.checksOk).toBe(0);
    expect(out.summary).toMatch(/bot protection/);
    expect(out.summary).toMatch(/No tables were ever seen/);
  });

  it("reports an unknown venue id as a data problem", async () => {
    const w = makeWorld({ findResult: { ok: false, reason: "venue_not_found", status: 200 } });
    const out = await runSnipe(params(w), depsFor(w));
    expect(out.summary).toMatch(/does not recognise this venue id/);
  });

  it("says plainly when checks worked but nothing ever appeared", async () => {
    const w = makeWorld({ findResult: FOUND, rounds: [[]] });
    const out = await runSnipe(params(w), depsFor(w));
    expect(out.booked).toBe(false);
    expect(out.counts.checksOk).toBeGreaterThan(0);
    expect(out.summary).toMatch(/no tables appeared/);
  });

  it("picks up a table that appears a few polls after the start", async () => {
    const w = makeWorld({ findResult: FOUND, rounds: [[], [], [], [slot(418, "2026-02-13", "19:00")]] });
    const out = await runSnipe(params(w), depsFor(w));
    expect(out.booked).toBe(true);
    expect(out.attempts).toBe(4);
  });

  it("stops when the snipe is cancelled mid-run", async () => {
    const w = makeWorld({ findResult: FOUND, rounds: [[]], cancelled: true });
    const out = await runSnipe(params(w, { deadlineMs: w.clock + 60_000 }), depsFor(w));
    expect(out.booked).toBe(false);
    expect(out.summary).toMatch(/cancelled/);
    expect(w.clock - 1_000_000).toBeLessThan(15_000);
  });

  it("ignores slots Resy returns for a different date than the one asked", async () => {
    const w = makeWorld({ findResult: FOUND, rounds: [[slot(418, "2026-02-20", "19:00")]] });
    const out = await runSnipe(params(w), depsFor(w));
    expect(out.booked).toBe(false);
    expect(w.calls.book).toHaveLength(0);
  });
});
