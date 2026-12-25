import { describe, it, expect } from "vitest";
import { restaurants } from "@/data/restaurants";
import { verification } from "@/data/verification";
import { parseBookingTimeTo24 } from "@/lib/nyTime";
import { advanceDaysFromCalendar } from "@/lib/workerSync";

const resyRestaurants = restaurants.filter(
  (r) => r.resyUrl !== null && (r.reservationMethod === "resy" || r.reservationMethod === "both"),
);

describe("restaurant data integrity", () => {
  it("has at least 30 restaurants", () => {
    expect(restaurants.length).toBeGreaterThanOrEqual(30);
  });

  it("all IDs are unique", () => {
    const ids = restaurants.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("all restaurants have required string fields", () => {
    restaurants.forEach((r) => {
      expect(r.id, `${r.name}: id`).toBeTruthy();
      expect(r.name, `${r.name}: name`).toBeTruthy();
      expect(r.neighborhood, `${r.name}: neighborhood`).toBeTruthy();
      expect(r.cuisine, `${r.name}: cuisine`).toBeTruthy();
    });
  });

  it("all resy restaurants have a resyUrl", () => {
    resyRestaurants.forEach((r) => {
      expect(r.resyUrl, `${r.name}: resyUrl`).toBeTruthy();
      expect(r.resyUrl, `${r.name}: resyUrl format`).toMatch(/^https:\/\/resy\.com/);
    });
  });

  it("resyVenueId is a positive integer or null", () => {
    restaurants.forEach((r) => {
      if (r.resyVenueId !== null) {
        expect(Number.isInteger(r.resyVenueId), `${r.name}: resyVenueId is integer`).toBe(true);
        expect(r.resyVenueId, `${r.name}: resyVenueId > 0`).toBeGreaterThan(0);
      }
    });
  });

  it("advanceDays is a positive integer for all restaurants", () => {
    restaurants.forEach((r) => {
      expect(Number.isInteger(r.advanceDays), `${r.name}: advanceDays integer`).toBe(true);
      expect(r.advanceDays, `${r.name}: advanceDays > 0`).toBeGreaterThan(0);
      expect(r.advanceDays, `${r.name}: advanceDays <= 60`).toBeLessThanOrEqual(60);
    });
  });

  it("bookingTime is null or matches HH:MM AM/PM ET format", () => {
    restaurants.forEach((r) => {
      if (r.bookingTime !== null) {
        expect(r.bookingTime, `${r.name}: bookingTime format`).toMatch(
          /^\d{1,2}:\d{2} (AM|PM) ET$/,
        );
      }
    });
  });

  it("city is one of nyc, miami, hamptons", () => {
    const validCities = new Set(["nyc", "miami", "hamptons"]);
    restaurants.forEach((r) => {
      expect(validCities.has((r as any).city), `${r.name}: city`).toBe(true);
    });
  });

  it("priceRange uses valid values", () => {
    const valid = new Set(["$$", "$$$", "$$$$"]);
    restaurants.forEach((r) => {
      expect(valid.has(r.priceRange), `${r.name}: priceRange`).toBe(true);
    });
  });

  it("category arrays are non-empty and use valid values", () => {
    const valid = new Set(["dinner", "bar", "brunch"]);
    restaurants.forEach((r) => {
      expect((r as any).category?.length, `${r.name}: category non-empty`).toBeGreaterThan(0);
      ((r as any).category as string[]).forEach((c: string) => {
        expect(valid.has(c), `${r.name}: category "${c}"`).toBe(true);
      });
    });
  });

  it("advance windows match what Resy's calendar showed on 2026-12-24 (see src/data/verification.ts)", () => {
    const check = (id: string, days: number) => {
      const r = restaurants.find((x) => x.id === id);
      expect(r, `${id} exists`).toBeDefined();
      expect(r!.advanceDays, `${id}: advanceDays`).toBe(days);
    };
    check("carbone", 30);
    check("torrisi", 30);
    check("claud", 14);
    check("lartusi", 14);
    // These read one day less than the round number usually quoted ("28 days", "21 days", "14 days"):
    check("lilia", 27);
    check("4-charles", 20);
    check("via-carota", 13);
  });

  it("release times that the restaurants state on their own Resy pages", () => {
    const check = (id: string, time: string | null) => {
      const r = restaurants.find((x) => x.id === id);
      expect(r, `${id} exists`).toBeDefined();
      expect(r!.bookingTime, `${id}: bookingTime`).toBe(time);
    };
    check("carbone", "10:00 AM ET");
    check("claud", "9:00 AM ET");
    check("4-charles", "9:00 AM ET");
    check("via-carota", "10:00 AM ET");
    check("cleo", "10:00 AM ET");
    check("kisa", "12:00 AM ET");
    check("cervos", "12:00 PM ET");
  });
});

describe("platform identifiers", () => {
  it("every restaurant has a verification record", () => {
    for (const r of restaurants) expect(verification[r.id], `${r.id}: verification entry`).toBeDefined();
    for (const id of Object.keys(verification)) expect(restaurants.some((r) => r.id === id), `${id}: stale verification entry`).toBe(true);
  });

  it("every Resy restaurant has a venue id and a canonical Resy URL", () => {
    for (const r of resyRestaurants) {
      expect(r.resyVenueId, `${r.id}: resyVenueId`).not.toBeNull();
      expect(r.resyUrl, `${r.id}: resyUrl`).toMatch(/^https:\/\/resy\.com\/cities\/[a-z-]+\/venues\/[a-z0-9-]+$/);
      expect(verification[r.id].identifier, `${r.id}: identifier verified`).toBe("verified");
    }
  });

  it("no two restaurants share a Resy venue id", () => {
    const ids = restaurants.map((r) => r.resyVenueId).filter((x): x is number => x !== null);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("non-Resy restaurants carry no stale Resy id", () => {
    for (const r of restaurants.filter((x) => x.reservationMethod === "opentable" || x.reservationMethod === "sevenrooms" || x.reservationMethod === "doordash")) {
      expect(r.resyVenueId, `${r.id}: resyVenueId must be null`).toBeNull();
    }
  });

  it("SevenRooms restaurants have a venue slug; OpenTable slugs and ids are well-formed or null", () => {
    for (const r of restaurants) {
      if (r.reservationMethod === "sevenrooms") expect(r.sevenRoomsVenueId, `${r.id}: sevenRoomsVenueId`).toMatch(/^[A-Za-z0-9]+$/);
      if (r.openTableSlug !== null) expect(r.openTableSlug, `${r.id}: openTableSlug`).toMatch(/^[a-z0-9-]+$/);
      if (r.openTableRid !== null) {
        expect(Number.isInteger(r.openTableRid) && r.openTableRid > 0, `${r.id}: openTableRid`).toBe(true);
        expect(r.reservationMethod, `${r.id}: rid only on OpenTable restaurants`).toBe("opentable");
      }
    }
  });

  it("an unverified identifier is never stored: unknown means null", () => {
    for (const r of restaurants) {
      const v = verification[r.id];
      if (v.identifier !== "verified") {
        expect(r.resyVenueId, `${r.id}`).toBeNull();
        expect(r.openTableSlug, `${r.id}`).toBeNull();
        expect(r.openTableRid, `${r.id}`).toBeNull();
        expect(r.sevenRoomsVenueId, `${r.id}`).toBeNull();
      }
    }
  });

  it("a release time is present exactly when there is some evidence for it, and parses", () => {
    for (const r of restaurants) {
      const v = verification[r.id];
      if (v.dropTime === "unknown") expect(r.bookingTime, `${r.id}: unknown release time must be null`).toBeNull();
      else expect(parseBookingTimeTo24(r.bookingTime), `${r.id}: bookingTime parses`).toMatch(/^\d{2}:\d{2}$/);
      expect(v.note.length, `${r.id}: verification note`).toBeGreaterThan(10);
    }
  });

  it("works out the advance window from the live calendar relative to the release time", () => {
    // Evening, after the 10:00 release: last bookable day is today + N.
    expect(advanceDaysFromCalendar("2026-12-24", "2027-01-23", "23:28", "10:00")).toBe(30);
    // Morning, before the release: last bookable day is still today + N - 1.
    expect(advanceDaysFromCalendar("2026-12-25", "2027-01-23", "08:00", "10:00")).toBe(30);
    // A midnight release has always already happened.
    expect(advanceDaysFromCalendar("2026-12-25", "2027-01-09", "00:05", "00:00")).toBe(15);
    // A calendar that ended in the past says nothing.
    expect(advanceDaysFromCalendar("2026-12-25", "2026-12-22", "12:00", "10:00")).toBeNull();
  });
});
