import { describe, it, expect } from "vitest";
import {
  addDays,
  diningDateForNextDrop,
  nextDropInstant,
  nyDateString,
  nyForwardDates,
  nyHour,
  parseBookingTimeTo24,
  parseTime24,
  weekdayName,
  zonedTimeToUtc,
} from "@/lib/nyTime";
import { getForwardDates, isQuietHours } from "@/lib/resyApi";

const utc = (iso: string) => new Date(iso);

describe("New York calendar dates", () => {
  it("uses the New York date, not the UTC date, in the evening", () => {
    // 9:30 PM on Jan 14 in New York is already Jan 15 in UTC.
    const now = utc("2026-01-15T02:30:00Z");
    expect(nyDateString(now)).toBe("2026-01-14");
    expect(getForwardDates(3, now)).toEqual(["2026-01-14", "2026-01-15", "2026-01-16"]);
  });

  it("handles summer (EDT) and winter (EST) offsets", () => {
    expect(nyDateString(utc("2026-07-01T03:59:00Z"))).toBe("2026-06-30"); // 11:59 PM EDT
    expect(nyDateString(utc("2026-07-01T04:00:00Z"))).toBe("2026-07-01"); // midnight EDT
    expect(nyDateString(utc("2026-01-01T04:59:00Z"))).toBe("2025-12-31"); // 11:59 PM EST
    expect(nyDateString(utc("2026-01-01T05:00:00Z"))).toBe("2026-01-01");
  });

  it("reads the hour correctly in both seasons (no fixed UTC-5)", () => {
    expect(nyHour(utc("2026-07-01T10:30:00Z"))).toBe(6); // EDT: UTC-4
    expect(nyHour(utc("2026-01-01T10:30:00Z"))).toBe(5); // EST: UTC-5
    expect(isQuietHours(utc("2026-07-01T10:30:00Z"))).toBe(true); // 6:30 AM EDT
    expect(isQuietHours(utc("2026-07-01T11:30:00Z"))).toBe(false); // 7:30 AM EDT
  });

  it("does calendar arithmetic across month, year and DST boundaries", () => {
    expect(addDays("2026-01-31", 1)).toBe("2026-02-01");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-03-07", 2)).toBe("2026-03-09"); // spans spring-forward
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(weekdayName("2026-12-25")).toBe("friday");
    expect(nyForwardDates(2, utc("2026-03-08T04:30:00Z"))).toEqual(["2026-03-07", "2026-03-08"]);
  });
});

describe("zonedTimeToUtc", () => {
  it("converts wall-clock New York times in winter and summer", () => {
    expect(zonedTimeToUtc("2026-01-15", "09:00").toISOString()).toBe("2026-01-15T14:00:00.000Z");
    expect(zonedTimeToUtc("2026-07-15", "09:00").toISOString()).toBe("2026-07-15T13:00:00.000Z");
    expect(zonedTimeToUtc("2026-07-15", "00:00").toISOString()).toBe("2026-07-15T04:00:00.000Z");
  });

  it("is right on the days the clocks change", () => {
    // 2026-03-08: clocks jump 2:00 → 3:00 AM.
    expect(zonedTimeToUtc("2026-03-08", "00:00").toISOString()).toBe("2026-03-08T05:00:00.000Z"); // still EST
    expect(zonedTimeToUtc("2026-03-08", "09:00").toISOString()).toBe("2026-03-08T13:00:00.000Z"); // now EDT
    // 2026-11-01: clocks fall back 2:00 → 1:00 AM.
    expect(zonedTimeToUtc("2026-11-01", "00:00").toISOString()).toBe("2026-11-01T04:00:00.000Z"); // still EDT
    expect(zonedTimeToUtc("2026-11-01", "09:00").toISOString()).toBe("2026-11-01T14:00:00.000Z"); // now EST
    expect(zonedTimeToUtc("2026-11-01", "03:00").toISOString()).toBe("2026-11-01T08:00:00.000Z");
  });
});

describe("nextDropInstant", () => {
  it("is later today when the drop has not happened yet", () => {
    const now = utc("2026-01-15T13:00:00Z"); // 8:00 AM EST
    expect(nextDropInstant("09:00", now).toISOString()).toBe("2026-01-15T14:00:00.000Z");
  });

  it("is tomorrow when the drop already happened, or is exactly now", () => {
    expect(nextDropInstant("09:00", utc("2026-01-15T14:00:00Z")).toISOString()).toBe("2026-01-16T14:00:00.000Z");
    expect(nextDropInstant("09:00", utc("2026-01-15T20:00:00Z")).toISOString()).toBe("2026-01-16T14:00:00.000Z");
  });

  it("uses New York's 'today' when UTC has already rolled over", () => {
    // 8:00 PM EST on the 14th (UTC is the 15th). Next 9 AM drop is on the 15th, 13 hours away.
    const now = utc("2026-01-15T01:00:00Z");
    expect(nextDropInstant("09:00", now).toISOString()).toBe("2026-01-15T14:00:00.000Z");
  });

  it("handles midnight drops", () => {
    // 11:30 PM EDT → the midnight 30 minutes later.
    expect(nextDropInstant("00:00", utc("2026-07-02T03:30:00Z")).toISOString()).toBe("2026-07-02T04:00:00.000Z");
    // 12:30 AM EDT → the following midnight.
    expect(nextDropInstant("00:00", utc("2026-07-02T04:30:00Z")).toISOString()).toBe("2026-07-03T04:00:00.000Z");
  });

  it("is exactly 23 or 25 hours apart across the clock changes", () => {
    // Scheduled the evening before spring-forward for a 9 AM drop the next morning.
    const beforeSpring = utc("2026-03-08T01:00:00Z"); // 8 PM EST Mar 7
    expect(nextDropInstant("09:00", beforeSpring).toISOString()).toBe("2026-03-08T13:00:00.000Z");
    // 9 AM Mar 7 (EST) → 9 AM Mar 8 (EDT) is 23 hours.
    const a = nextDropInstant("09:00", utc("2026-03-07T13:59:00Z"));
    const b = nextDropInstant("09:00", utc("2026-03-07T14:00:01Z"));
    expect((b.getTime() - a.getTime()) / 3_600_000).toBe(23);
    // 9 AM Oct 31 (EDT) → 9 AM Nov 1 (EST) is 25 hours.
    const c = nextDropInstant("09:00", utc("2026-10-31T12:59:00Z"));
    const d = nextDropInstant("09:00", utc("2026-10-31T13:00:01Z"));
    expect((d.getTime() - c.getTime()) / 3_600_000).toBe(25);
  });

  it("rejects malformed times instead of scheduling something arbitrary", () => {
    for (const bad of ["9", "25:00", "09:60", "", "9:00 AM"]) {
      expect(() => nextDropInstant(bad)).toThrow();
    }
  });
});

describe("diningDateForNextDrop", () => {
  it("is the drop's New York date plus the advance window", () => {
    // 8 AM EST Jan 15, drop at 9 AM today, 14 days ahead → Jan 29.
    expect(diningDateForNextDrop(14, "09:00", utc("2026-01-15T13:00:00Z"))).toBe("2026-01-29");
    // After today's drop → tomorrow's drop → Jan 30.
    expect(diningDateForNextDrop(14, "09:00", utc("2026-01-15T15:00:00Z"))).toBe("2026-01-30");
    // 8 PM EST Jan 14 (UTC already Jan 15): the next drop is Jan 15 → Jan 29, not Jan 30.
    expect(diningDateForNextDrop(14, "09:00", utc("2026-01-15T01:00:00Z"))).toBe("2026-01-29");
    // Midnight drop scheduled at 11:30 PM: fires on the next calendar day.
    expect(diningDateForNextDrop(6, "00:00", utc("2026-07-02T03:30:00Z"))).toBe("2026-07-08");
  });

  it("lands on the right calendar date across a DST change", () => {
    // Drop Mar 1 (EST), 28 days ahead → Mar 29 (EDT). Adding 28×24h to the instant would be wrong for a midnight drop.
    expect(diningDateForNextDrop(28, "00:00", utc("2026-03-01T04:30:00Z"))).toBe("2026-03-29");
  });
});

describe("time parsing", () => {
  it("parses the data file's booking-time format", () => {
    expect(parseBookingTimeTo24("9:00 AM ET")).toBe("09:00");
    expect(parseBookingTimeTo24("12:00 AM ET")).toBe("00:00");
    expect(parseBookingTimeTo24("12:00 PM ET")).toBe("12:00");
    expect(parseBookingTimeTo24("11:30 PM ET")).toBe("23:30");
    expect(parseBookingTimeTo24(null)).toBeNull();
    expect(parseBookingTimeTo24("rolling")).toBeNull();
    expect(parseBookingTimeTo24("13:00 PM ET")).toBeNull();
  });
  it("parses 24h times strictly", () => {
    expect(parseTime24("19:30")).toEqual({ hour: 19, minute: 30 });
    expect(parseTime24("9:05")).toEqual({ hour: 9, minute: 5 });
    for (const bad of ["24:00", "19:60", "7pm", "", null, 1900]) expect(parseTime24(bad)).toBeNull();
  });
});
