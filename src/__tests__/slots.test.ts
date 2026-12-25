import { describe, it, expect } from "vitest";
import { rankSlots, scoreSlotTime, timeInWindow } from "@/lib/slotSelection";
import { filterDatesByPreference, slotEligibleForAutoBook, slotMatchesFilters, type TimeFilters } from "@/lib/slotFilters";

const slots = (...times: string[]) => times.map((time) => ({ time }));

describe("rankSlots", () => {
  it("returns nothing when no times were requested (never 'book whatever is first')", () => {
    expect(rankSlots(slots("17:00", "19:00", "22:45"), [], 30)).toEqual([]);
  });

  it("never returns a slot outside the radius, however little else there is", () => {
    // The old Worker logic took the first slot at-or-after the preference, even hours later.
    expect(rankSlots(slots("22:45"), ["19:00"], 30)).toEqual([]);
    expect(rankSlots(slots("17:00", "22:45"), ["19:00"], 60)).toEqual([]);
    expect(rankSlots(slots("18:29", "19:31"), ["19:00"], 30)).toEqual([]);
    expect(rankSlots(slots("18:30", "19:30"), ["19:00"], 30).map((s) => s.time)).toEqual(["18:30", "19:30"]);
  });

  it("orders by closeness to any requested time, not by list position", () => {
    // An exact 20:00 beats a 19:30 that is 30 min from the first-listed time.
    expect(rankSlots(slots("19:30", "20:00"), ["19:00", "20:00"], 30).map((s) => s.time)).toEqual(["20:00", "19:30"]);
    expect(rankSlots(slots("21:00", "19:15", "19:00", "18:45"), ["19:00"], 120).map((s) => s.time)).toEqual(["19:00", "18:45", "19:15", "21:00"]);
  });

  it("breaks ties by the order the times were requested", () => {
    expect(rankSlots(slots("19:00", "20:00"), ["20:00", "19:00"], 15).map((s) => s.time)).toEqual(["20:00", "19:00"]);
  });

  it("ignores malformed times on either side", () => {
    expect(rankSlots(slots("", "abc", "19:00"), ["x", "19:00"], 30).map((s) => s.time)).toEqual(["19:00"]);
    expect(scoreSlotTime("19:00", ["nope"], 30)).toBeNull();
  });
});

describe("user filters", () => {
  const filters: TimeFilters = {
    preferredDays: ["friday", "saturday"],
    dayTimeWindows: { friday: { start: "19:30", end: "21:30" } },
    blackoutDates: [{ date: "2026-01-09" }],
  };
  // 2026-01-16 is a Friday, 2026-01-17 a Saturday, 2026-01-15 a Thursday.

  it("timeInWindow is inclusive and open-ended when a bound is missing", () => {
    expect(timeInWindow("19:30", { start: "19:30", end: "21:30" })).toBe(true);
    expect(timeInWindow("21:30", { start: "19:30", end: "21:30" })).toBe(true);
    expect(timeInWindow("21:45", { start: "19:30", end: "21:30" })).toBe(false);
    expect(timeInWindow("23:00", { start: "19:30" })).toBe(true);
    expect(timeInWindow("05:00", undefined)).toBe(true);
  });

  it("display filter: preferred day + window, default window when none is saved, blackout wins", () => {
    expect(slotMatchesFilters({ date: "2026-01-16", time: "20:00" }, filters)).toBe(true);
    expect(slotMatchesFilters({ date: "2026-01-16", time: "18:00" }, filters)).toBe(false);
    expect(slotMatchesFilters({ date: "2026-01-15", time: "20:00" }, filters)).toBe(false); // Thursday
    // Saturday has no saved window → the 18:00–21:30 default the Settings screen shows.
    expect(slotMatchesFilters({ date: "2026-01-17", time: "18:00" }, filters)).toBe(true);
    expect(slotMatchesFilters({ date: "2026-01-17", time: "22:00" }, filters)).toBe(false);
    expect(slotMatchesFilters({ date: "2026-01-09", time: "20:00" }, filters)).toBe(false); // blackout Friday
    expect(slotMatchesFilters({ date: "2026-01-13", time: "03:00" }, {})).toBe(true); // no preferences: show all
  });

  it("auto-book filter refuses when there are no explicit preferences", () => {
    expect(slotEligibleForAutoBook({ date: "2026-01-16", time: "20:00" }, undefined)).toBe(false);
    expect(slotEligibleForAutoBook({ date: "2026-01-16", time: "20:00" }, {})).toBe(false);
    expect(slotEligibleForAutoBook({ date: "2026-01-16", time: "20:00" }, { preferredDays: [] })).toBe(false);
    expect(slotEligibleForAutoBook({ date: "2026-01-16", time: "20:00" }, filters)).toBe(true);
    expect(slotEligibleForAutoBook({ date: "2026-01-16", time: "22:00" }, filters)).toBe(false);
    expect(slotEligibleForAutoBook({ date: "2026-01-15", time: "20:00" }, filters)).toBe(false);
    expect(slotEligibleForAutoBook({ date: "2026-01-09", time: "20:00" }, filters)).toBe(false);
    // An open-ended window is not bounded enough for unattended booking.
    expect(slotEligibleForAutoBook({ date: "2026-01-16", time: "23:45" }, { preferredDays: ["friday"], dayTimeWindows: { friday: { start: "19:00" } } })).toBe(false);
  });

  it("filters dates by preferred day and blackout", () => {
    const dates = ["2026-01-08", "2026-01-09", "2026-01-10", "2026-01-16"];
    expect(filterDatesByPreference(dates, filters)).toEqual(["2026-01-10", "2026-01-16"]);
    expect(filterDatesByPreference(dates, undefined)).toEqual(dates);
    expect(filterDatesByPreference(dates, { blackoutDates: [{ date: "2026-01-08" }] })).toEqual(dates.slice(1));
  });
});
