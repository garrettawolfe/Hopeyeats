import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { _resetResyPace, monitoringPausedUntil, recordAccepted, recordRefused } from "@/lib/resyPace";
import { _resetBookingLocks } from "@/lib/bookingLock";
import { getAuthConfig, issueSessionToken, SESSION_COOKIE } from "@/lib/auth";
import type { AvailabilitySlot, CalendarResult, VenueCheck } from "@/lib/resyApi";
import { addDays, nyDateString, weekdayName } from "@/lib/nyTime";

// ── Everything that would reach Resy is mocked. ──
const fetchVenueCalendar = vi.fn<(...a: unknown[]) => Promise<CalendarResult>>();
const checkVenueAvailability = vi.fn<(...a: unknown[]) => Promise<VenueCheck>>();
vi.mock("@/lib/resyApi", async (orig) => ({
  ...(await orig<typeof import("@/lib/resyApi")>()),
  fetchVenueCalendar: (...a: unknown[]) => fetchVenueCalendar(...a),
  checkVenueAvailability: (...a: unknown[]) => checkVenueAvailability(...a),
  warmUpImperva: async () => {},
  hasValidCookies: () => true,
  isQuietHours: () => false,
  resolveVenueId: async () => null,
}));

const validateResyToken = vi.fn();
const lookupExistingReservations = vi.fn();
const getSlotDetails = vi.fn();
const bookReservation = vi.fn();
vi.mock("@/lib/resyBooking", async (orig) => ({
  ...(await orig<typeof import("@/lib/resyBooking")>()),
  validateResyToken: (...a: unknown[]) => validateResyToken(...a),
  lookupExistingReservations: (...a: unknown[]) => lookupExistingReservations(...a),
  getSlotDetails: (...a: unknown[]) => getSlotDetails(...a),
  bookReservation: (...a: unknown[]) => bookReservation(...a),
  invalidateReservationCache: () => {},
}));

const sendNotifications = vi.fn(async () => ({ sent: ["ntfy"], failed: [] as string[] }));
vi.mock("@/lib/notifications", async (orig) => ({
  ...(await orig<typeof import("@/lib/notifications")>()),
  sendNotifications: (...a: unknown[]) => sendNotifications(...(a as [])),
}));

const saved = { ...process.env };
let cookie = "";
let clientSeq = 0;

// The first Friday at least a week out, so it is inside every booking window.
const FRIDAY = (() => {
  let d = addDays(nyDateString(), 3);
  while (weekdayName(d) !== "friday") d = addDays(d, 1);
  return d;
})();
const SATURDAY = addDays(FRIDAY, 1);

const slot = (date: string, time: string): AvailabilitySlot => ({
  id: `418-${date}-${time}-Dining`, venueId: 418, venueName: "Lilia", date, time, dateTime: `${date} ${time}:00`,
  tableType: "Dining", minParty: 2, maxParty: 2, configToken: `cfg-${date}-${time}`, resyUrl: "https://resy.com/x",
});

const calendarWith = (available: string[]): CalendarResult => ({
  ok: true, availableDates: available, scheduledDates: [FRIDAY, SATURDAY], lastCalendarDay: SATURDAY,
});
const venueOk = (slots: AvailabilitySlot[]): VenueCheck => ({
  slots, status: "ok", datesChecked: 1, datesFailed: 0, okDates: [...new Set(slots.map((s) => s.date))],
});

const dinnerFilters = { preferredDays: ["friday"], dayTimeWindows: { friday: { start: "19:00", end: "21:00" } }, blackoutDates: [] };

async function poll(body: Record<string, unknown>, clientId = `c${++clientSeq}`) {
  const { POST } = await import("../app/api/resy-monitor/route");
  const res = await POST(new Request("https://app.example.com/api/resy-monitor", {
    method: "POST",
    headers: { host: "app.example.com", origin: "https://app.example.com", cookie, "content-type": "application/json" },
    body: JSON.stringify({ clientId, restaurantIds: ["lilia"], partySize: 2, timeFilters: dinnerFilters, ...body }),
  }));
  const events = (await res.text()).trim().split("\n").map((l) => JSON.parse(l) as Record<string, any>); // eslint-disable-line @typescript-eslint/no-explicit-any
  return {
    status: res.status,
    events,
    result: events.find((e) => e.type === "result")?.diff as Record<string, any> | undefined, // eslint-disable-line @typescript-eslint/no-explicit-any
    bookings: events.filter((e) => e.type === "booking"),
    done: events.find((e) => e.type === "done")?.pollResult as Record<string, any> | undefined, // eslint-disable-line @typescript-eslint/no-explicit-any
  };
}

beforeEach(() => {
  process.env.APP_PASSWORD = "correct horse battery";
  const cfg = getAuthConfig();
  if (!cfg.ok) throw new Error("auth");
  cookie = `${SESSION_COOKIE}=${issueSessionToken("Hope", cfg)}`;
  fetchVenueCalendar.mockReset().mockResolvedValue(calendarWith([FRIDAY]));
  checkVenueAvailability.mockReset().mockResolvedValue(venueOk([slot(FRIDAY, "19:30")]));
  _resetBookingLocks();
  _resetResyPace();
  validateResyToken.mockReset().mockResolvedValue({ authToken: "tok", paymentMethodId: 42, firstName: "", lastName: "", email: "", accountId: "id:1" });
  lookupExistingReservations.mockReset().mockResolvedValue({ reservations: [], known: true });
  getSlotDetails.mockReset().mockResolvedValue({ bookToken: "bt" });
  bookReservation.mockReset().mockResolvedValue({ success: true, reservationId: "R1" });
  sendNotifications.mockClear();
});
afterEach(() => {
  process.env = { ...saved };
});

describe("POST /api/resy-monitor — honest check status", () => {
  it("reports a blocked restaurant as failed/blocked and keeps the last known tables", async () => {
    const client = "sticky-client";
    const first = await poll({}, client);
    expect(first.result).toMatchObject({ status: "ok", totalAvailable: 1 });

    fetchVenueCalendar.mockResolvedValue({ ok: false, reason: "blocked", status: 403 });
    const blocked = await poll({}, client);
    expect(blocked.result).toMatchObject({ status: "failed", failure: "blocked" });
    expect(blocked.result!.currentSlots).toHaveLength(1); // last known, not wiped
    expect(blocked.result!.newSlots).toHaveLength(0);
    expect(blocked.done).toMatchObject({ checkedOk: 0, checkFailed: 1 });

    // Recovery with the same table: it must NOT be announced as new (the old bug).
    fetchVenueCalendar.mockResolvedValue(calendarWith([FRIDAY]));
    _resetResyPace(); // the pause has run out
    const recovered = await poll({ notifications: { ntfy: { enabled: true, topic: "t" } } }, client);
    expect(recovered.result).toMatchObject({ status: "ok" });
    expect(recovered.result!.newSlots).toHaveLength(0);
    expect(sendNotifications).not.toHaveBeenCalled();
  });

  it("reports an unknown venue id as such", async () => {
    fetchVenueCalendar.mockResolvedValue({ ok: false, reason: "venue_not_found", status: 200 });
    const r = await poll({});
    expect(r.result).toMatchObject({ status: "failed", failure: "venue_not_found" });
  });

  it("a sold-out calendar is a real 'no tables' answer without opening any date", async () => {
    fetchVenueCalendar.mockResolvedValue(calendarWith([]));
    const r = await poll({});
    expect(r.result).toMatchObject({ status: "ok", totalAvailable: 0 });
    expect(checkVenueAvailability).not.toHaveBeenCalled();
  });

  it("only opens dates on preferred days, and lists the rest of the available dates instead of calling them a failure", async () => {
    const fridays = [FRIDAY, addDays(FRIDAY, 7), addDays(FRIDAY, 14), addDays(FRIDAY, 21), addDays(FRIDAY, 28)];
    fetchVenueCalendar.mockResolvedValue({ ok: true, availableDates: [...fridays, SATURDAY], scheduledDates: [...fridays, SATURDAY], lastCalendarDay: fridays[4] });
    const r = await poll({});
    const opened = checkVenueAvailability.mock.calls[0][3] as string[];
    expect(opened).toEqual(fridays.slice(0, 2));
    expect(opened).not.toContain(SATURDAY);
    expect(r.result!.status).toBe("ok");
    expect(r.result!.moreAvailableDates).toEqual(fridays.slice(2));
  });

  it("pushes genuinely new matching tables once, and not to a second tab for the same channel", async () => {
    const client = "push-client";
    checkVenueAvailability.mockResolvedValue(venueOk([]));
    fetchVenueCalendar.mockResolvedValue(calendarWith([FRIDAY]));
    await poll({ notifications: { ntfy: { enabled: true, topic: "topic-a" } } }, client);
    await poll({ notifications: { ntfy: { enabled: true, topic: "topic-a" } } }, "other-tab");
    expect(sendNotifications).not.toHaveBeenCalled(); // baselines

    checkVenueAvailability.mockResolvedValue(venueOk([slot(FRIDAY, "20:00"), slot(FRIDAY, "22:30")]));
    const r = await poll({ notifications: { ntfy: { enabled: true, topic: "topic-a" } } }, client);
    expect(r.result!.newSlots).toHaveLength(2);
    expect(sendNotifications).toHaveBeenCalledTimes(1);
    const alerts = (sendNotifications.mock.calls[0] as unknown[])[1] as Array<{ newSlots: AvailabilitySlot[] }>;
    expect(alerts[0].newSlots.map((s) => s.time)).toEqual(["20:00"]); // 22:30 is outside the window

    await poll({ notifications: { ntfy: { enabled: true, topic: "topic-a" } } }, "other-tab");
    expect(sendNotifications).toHaveBeenCalledTimes(1);
  });
});

describe("POST /api/resy-monitor — auto-book", () => {
  const auto = { authToken: "tok", autoBookIds: ["lilia"], autoBookFilters: dinnerFilters };

  it("books one table inside the window and reports it", async () => {
    checkVenueAvailability.mockResolvedValue(venueOk([slot(FRIDAY, "17:30"), slot(FRIDAY, "19:30"), slot(FRIDAY, "22:00")]));
    const r = await poll(auto);
    expect(bookReservation).toHaveBeenCalledTimes(1);
    expect(getSlotDetails.mock.calls[0][1]).toBe(`cfg-${FRIDAY}-19:30`);
    expect(r.bookings).toHaveLength(1);
    expect(r.bookings[0]).toMatchObject({ success: true, date: FRIDAY, time: "19:30" });
  });

  it("books nothing when nothing is inside the window", async () => {
    checkVenueAvailability.mockResolvedValue(venueOk([slot(FRIDAY, "17:30"), slot(FRIDAY, "22:00")]));
    const r = await poll(auto);
    expect(bookReservation).not.toHaveBeenCalled();
    expect(r.bookings).toHaveLength(0);
  });

  it("books nothing without explicit booking preferences (never 'book anything')", async () => {
    await poll({ authToken: "tok", autoBookIds: ["lilia"] });
    await poll({ authToken: "tok", autoBookIds: ["lilia"], autoBookFilters: { preferredDays: [], dayTimeWindows: {} } });
    expect(bookReservation).not.toHaveBeenCalled();
  });

  it("the brunch view (timeFilters) cannot change what gets booked", async () => {
    // Screen shows the weekend brunch view; the real preference is Friday dinner.
    fetchVenueCalendar.mockResolvedValue(calendarWith([SATURDAY]));
    checkVenueAvailability.mockResolvedValue(venueOk([{ ...slot(SATURDAY, "12:30") }]));
    const r = await poll({
      ...auto,
      timeFilters: { preferredDays: ["friday", "saturday", "sunday"], dayTimeWindows: { saturday: { start: "12:00", end: "15:30" } }, blackoutDates: [] },
    });
    expect(bookReservation).not.toHaveBeenCalled();
    expect(r.bookings).toHaveLength(0);
  });

  it("does not book when the account already holds a table at that restaurant, and tells the client to stop", async () => {
    lookupExistingReservations.mockResolvedValue({ known: true, reservations: [{ reservationId: "x", venue: "Lilia", venueId: 418, date: addDays(FRIDAY, 7), time: "20:00", partySize: 2 }] });
    const r = await poll(auto);
    expect(bookReservation).not.toHaveBeenCalled();
    expect(r.events.some((e) => e.type === "autobook_done" && e.restaurantId === "lilia")).toBe(true);
  });

  it("does not book over another dinner that night", async () => {
    lookupExistingReservations.mockResolvedValue({ known: true, reservations: [{ reservationId: "y", venue: "Carbone", venueId: 6194, date: FRIDAY, time: "20:30", partySize: 2 }] });
    await poll(auto);
    expect(bookReservation).not.toHaveBeenCalled();
  });

  it("refuses to book when existing reservations cannot be read", async () => {
    lookupExistingReservations.mockResolvedValue({ known: false, reservations: [] });
    const r = await poll(auto);
    expect(bookReservation).not.toHaveBeenCalled();
    expect(r.bookings[0]).toMatchObject({ success: false });
    expect(r.bookings[0].error).toMatch(/double booking/);
  });

  it("does not auto-book with a Resy login that cannot be confirmed or has no card", async () => {
    validateResyToken.mockResolvedValueOnce({ error: "expired", invalid: true });
    const a = await poll(auto);
    expect(a.events.some((e) => e.type === "autobook_unavailable")).toBe(true);
    validateResyToken.mockResolvedValueOnce({ authToken: "tok", paymentMethodId: null, firstName: "", lastName: "", email: "", accountId: "id:1" });
    await poll(auto);
    expect(bookReservation).not.toHaveBeenCalled();
  });

  it("stops after an unclear booking response instead of trying the next table", async () => {
    checkVenueAvailability.mockResolvedValue(venueOk([slot(FRIDAY, "19:30"), slot(FRIDAY, "20:00")]));
    bookReservation.mockResolvedValue({ success: false, uncertain: true, error: "timeout" });
    const r = await poll(auto);
    expect(bookReservation).toHaveBeenCalledTimes(1);
    expect(r.events.some((e) => e.type === "autobook_done" && e.uncertain === true)).toBe(true);
    expect(r.bookings[0].error).toMatch(/MAY be booked/);
  });

  it("moves to the next table when a booking is definitely refused", async () => {
    checkVenueAvailability.mockResolvedValue(venueOk([slot(FRIDAY, "19:30"), slot(FRIDAY, "20:00")]));
    bookReservation.mockResolvedValueOnce({ success: false, error: "slot already booked" }).mockResolvedValueOnce({ success: true, reservationId: "R2" });
    const r = await poll(auto);
    expect(bookReservation).toHaveBeenCalledTimes(2);
    expect(r.bookings.filter((b) => b.success)).toHaveLength(1);
  });

  it("two polls at the same moment for the same Resy account cannot both book", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    bookReservation.mockImplementation(async () => {
      await gate;
      return { success: true, reservationId: "R1" };
    });
    const first = poll(auto, "tab-1");
    // Give the first poll time to take the lock and reach the booking call.
    await new Promise((r) => setTimeout(r, 50));
    const secondPoll = poll(auto, "tab-2");
    await new Promise((r) => setTimeout(r, 50));
    release();
    const [done, second] = await Promise.all([first, secondPoll]);
    expect(bookReservation).toHaveBeenCalledTimes(1);
    expect(done.bookings.filter((b) => b.success)).toHaveLength(1);
    expect(second.events.some((e) => e.type === "autobook_unavailable")).toBe(true);

    // The lock is released afterwards.
    lookupExistingReservations.mockResolvedValue({ known: true, reservations: [{ reservationId: "R1", venue: "Lilia", venueId: 418, date: FRIDAY, time: "19:30", partySize: 2 }] });
    const third = await poll(auto, "tab-2");
    expect(third.events.some((e) => e.type === "autobook_unavailable")).toBe(false);
    expect(bookReservation).toHaveBeenCalledTimes(1);
  });
});

describe("pacing", () => {
  const blocked: CalendarResult = { ok: false, reason: "blocked" } as CalendarResult;
  const many = ["lilia", "misi", "carbone", "torrisi", "claud", "pastis"];

  it("stops asking Resy after refusals, for every client, and says so", async () => {
    fetchVenueCalendar.mockResolvedValue(blocked);
    await poll({ restaurantIds: many });
    const asked = fetchVenueCalendar.mock.calls.length;
    expect(asked).toBeLessThan(many.length);
    const r = await poll({ restaurantIds: many }, "another-tab");
    expect(fetchVenueCalendar.mock.calls.length).toBe(asked);
    expect(r.events.filter((e) => e.type === "result").every((e) => e.diff.failure === "blocked")).toBe(true);
    expect(r.events.find((e) => e.type === "done")!.pollResult.pausedUntil).toBeGreaterThan(Date.now());
  }, 20_000);

  it("pauses longer each time, up to an hour, and forgets after a good poll", () => {
    const minutes = (n: number) => n * 60_000;
    expect(recordRefused(0)).toBe(minutes(10));
    expect(recordRefused(0)).toBe(minutes(20));
    for (let i = 0; i < 5; i++) recordRefused(0);
    expect(recordRefused(0)).toBe(minutes(60));
    expect(monitoringPausedUntil(minutes(61))).toBeNull();
    recordAccepted();
    expect(recordRefused(0)).toBe(minutes(10));
  });
});
