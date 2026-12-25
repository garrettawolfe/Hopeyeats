/**
 * Run with: npm run verify:venues
 *
 * Checks the identifiers in src/data/restaurants.ts against the platforms'
 * public, read-only endpoints (no login, nothing is booked):
 *
 *   Resy        GET /3/venue?id=<id>          → the id must exist and its url_slug must match resyUrl
 *               GET /4/venue/calendar          → reports how far ahead Resy currently lets anyone book
 *   SevenRooms  GET /api-yoa/availability/widget/range → the venue slug must exist
 *
 * OpenTable blocks scripted requests, so its slugs / ids cannot be checked here.
 *
 * Exit code 1 if anything is wrong. Run it in the evening New York time for the
 * most meaningful "advance window" numbers (after the day's releases).
 */

import { restaurants } from "../src/data/restaurants";
import { addDays, nyDateString } from "../src/lib/nyTime";
import { sevenRoomsRangeUrl } from "../src/lib/externalMonitor";

const RESY_API_KEY = "VbWk7s3L4KiK5fzlO7JD3Q5EYolJI7n5";
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const resyHeaders = {
  Authorization: `ResyAPI api_key="${RESY_API_KEY}"`,
  Accept: "application/json",
  "User-Agent": UA,
  Origin: "https://resy.com",
  Referer: "https://resy.com/",
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function getJson(url: string, headers: Record<string, string>, tries = 3): Promise<{ status: number; data: unknown }> {
  let last = { status: 0, data: null as unknown };
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
      last = { status: res.status, data: await res.json().catch(() => null) };
      // Resy's calendar endpoint throws intermittent 500s; anything else is a real answer.
      if (res.status !== 500) return last;
    } catch {
      /* retry */
    }
    await sleep(1000);
  }
  return last;
}

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

async function main() {
  const problems: string[] = [];
  const today = nyDateString();

  console.log(`Resy (New York date ${today})\n`);
  for (const r of restaurants.filter((x) => x.reservationMethod === "resy" || x.reservationMethod === "both")) {
    const slug = r.resyUrl?.split("/venues/")[1] ?? null;
    if (!r.resyVenueId) {
      problems.push(`${r.id}: no resyVenueId`);
      console.log(`✗ ${r.name}: no resyVenueId in the data file`);
      continue;
    }
    const venue = await getJson(`https://api.resy.com/3/venue?id=${r.resyVenueId}`, resyHeaders);
    const v = venue.data as { id?: { resy?: number }; name?: string; url_slug?: string } | null;
    if (venue.status !== 200 || v?.id?.resy !== r.resyVenueId) {
      problems.push(`${r.id}: Resy does not recognise venue id ${r.resyVenueId} (HTTP ${venue.status})`);
      console.log(`✗ ${r.name}: id ${r.resyVenueId} not found on Resy`);
      await sleep(500);
      continue;
    }
    if (v.url_slug !== slug) {
      problems.push(`${r.id}: id ${r.resyVenueId} is "${v.name}" (${v.url_slug}) but resyUrl says ${slug}`);
    }
    const cal = await getJson(
      `https://api.resy.com/4/venue/calendar?venue_id=${r.resyVenueId}&num_seats=2&start_date=${today}&end_date=${addDays(today, 45)}`,
      resyHeaders,
    );
    const last = (cal.data as { last_calendar_day?: string | null } | null)?.last_calendar_day ?? null;
    const window = last ? daysBetween(today, last) : null;
    const windowNote =
      window === null ? "booking window unknown" : window < 0 ? "NOT TAKING RESERVATIONS on Resy" : `books ${window} days ahead (data says ${r.advanceDays})`;
    if (window !== null && window < 0) problems.push(`${r.id}: Resy calendar ended ${last} — the venue appears to have left Resy`);
    else if (window !== null && Math.abs(window - r.advanceDays) > 1) problems.push(`${r.id}: Resy books ${window} days ahead, data says ${r.advanceDays}`);
    console.log(`${v.url_slug === slug ? "✓" : "✗"} ${r.name}: ${v.name} [${v.url_slug}] — ${windowNote}`);
    await sleep(600);
  }

  console.log(`\nSevenRooms\n`);
  for (const r of restaurants.filter((x) => x.reservationMethod === "sevenrooms")) {
    if (!r.sevenRoomsVenueId) {
      problems.push(`${r.id}: no sevenRoomsVenueId`);
      console.log(`✗ ${r.name}: no SevenRooms venue id in the data file`);
      continue;
    }
    const res = await getJson(sevenRoomsRangeUrl(r.sevenRoomsVenueId, today, 3, 2), { "User-Agent": UA, Accept: "application/json" }, 1);
    const ok = res.status === 200 && Boolean((res.data as { data?: { availability?: unknown } } | null)?.data?.availability);
    if (!ok) problems.push(`${r.id}: SevenRooms does not recognise "${r.sevenRoomsVenueId}" (HTTP ${res.status})`);
    console.log(`${ok ? "✓" : "✗"} ${r.name}: ${r.sevenRoomsVenueId}`);
    await sleep(600);
  }

  const ot = restaurants.filter((x) => x.reservationMethod === "opentable");
  console.log(`\nOpenTable: ${ot.length} restaurants not checked (OpenTable blocks scripted requests).`);

  if (problems.length > 0) {
    console.log(`\n${problems.length} problem(s):`);
    for (const p of problems) console.log(`  - ${p}`);
    process.exit(1);
  }
  console.log("\nAll checkable identifiers are valid.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
