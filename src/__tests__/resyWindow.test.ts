import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { getAuthConfig, issueSessionToken, SESSION_COOKIE } from "@/lib/auth";
import type { CalendarResult } from "@/lib/resyApi";
import { addDays, nyDateString } from "@/lib/nyTime";

const fetchVenueCalendar = vi.fn<(...a: unknown[]) => Promise<CalendarResult>>();
vi.mock("@/lib/resyApi", async (orig) => ({
  ...(await orig<typeof import("@/lib/resyApi")>()),
  fetchVenueCalendar: (...a: unknown[]) => fetchVenueCalendar(...a),
  hasValidCookies: () => cookiesReady,
  warmUpImperva: async () => { warmUps++; cookiesReady = true; },
}));
let cookiesReady = false;
let warmUps = 0;

const saved = { ...process.env };
let cookie = "";
const today = nyDateString();

beforeEach(() => {
  vi.resetModules();
  process.env.APP_PASSWORD = "correct horse battery";
  const cfg = getAuthConfig();
  if (!cfg.ok) throw new Error("auth");
  cookie = `${SESSION_COOKIE}=${issueSessionToken("Hope", cfg)}`;
  fetchVenueCalendar.mockReset();
  cookiesReady = false;
  warmUps = 0;
});
afterEach(() => {
  process.env = { ...saved };
});

async function get(query: string) {
  const { GET } = await import("../app/api/resy-window/route");
  const res = await GET(new Request(`https://app.example.com/api/resy-window?${query}`, { headers: { host: "app.example.com", cookie } }));
  return (await res.json()) as { windows: Record<string, Record<string, unknown>> };
}

describe("GET /api/resy-window", () => {
  it("gets Resy's cookies before the first lookup, and only once", async () => {
    fetchVenueCalendar.mockImplementation(async () => cookiesReady
      ? { ok: true, availableDates: [], scheduledDates: [], lastCalendarDay: addDays(today, 5) }
      : { ok: false, reason: "blocked" });
    const { windows } = await get("ids=lilia,misi");
    expect(windows.lilia.ok).toBe(true);
    expect(windows.misi.ok).toBe(true);
    expect(warmUps).toBe(1);
  });

  it("reports the last bookable date and the next date to open, straight from Resy's calendar", async () => {
    const last = addDays(today, 27);
    fetchVenueCalendar.mockResolvedValue({ ok: true, availableDates: [addDays(today, 3)], scheduledDates: [], lastCalendarDay: last });
    const { windows } = await get("ids=lilia&partySize=4");
    expect(windows.lilia).toEqual({ ok: true, lastBookableDate: last, nextDateToOpen: addDays(last, 1), availableDates: [addDays(today, 3)] });
    expect(fetchVenueCalendar.mock.calls[0][0]).toBe(418);
    expect(fetchVenueCalendar.mock.calls[0][3]).toBe(4);
  });

  it("says why when the window cannot be read, instead of inventing one", async () => {
    fetchVenueCalendar.mockResolvedValue({ ok: false, reason: "blocked", status: 403 });
    const { windows } = await get("ids=lilia,don-angie,nope");
    expect(windows.lilia).toMatchObject({ ok: false });
    expect(String(windows.lilia.reason)).toMatch(/bot protection/);
    expect(windows["don-angie"]).toMatchObject({ ok: false }); // not a Resy restaurant
    expect(windows.nope).toMatchObject({ ok: false });
  });

  it("treats a calendar that ended in the past as 'no open window'", async () => {
    fetchVenueCalendar.mockResolvedValue({ ok: true, availableDates: [], scheduledDates: [], lastCalendarDay: addDays(today, -2) });
    const { windows } = await get("ids=lilia");
    expect(windows.lilia).toMatchObject({ ok: false });
  });

  it("retries once on a transient error and caps the number of restaurants", async () => {
    const last = addDays(today, 14);
    fetchVenueCalendar
      .mockResolvedValueOnce({ ok: false, reason: "error", status: 500 })
      .mockResolvedValue({ ok: true, availableDates: [], scheduledDates: [], lastCalendarDay: last });
    const { windows } = await get("ids=claud");
    expect(windows.claud).toMatchObject({ ok: true, lastBookableDate: last });

    const many = await get("ids=lilia,carbone,torrisi,cote,kisa,misi,pastis,claud,lei");
    expect(Object.keys(many.windows).length).toBeLessThanOrEqual(6);
  });
});
