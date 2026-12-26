/**
 * OpenTable and SevenRooms availability checks.
 *
 * These platforms are NOT booked by this app; it only looks for open tables and
 * deep-links to the platform. The important rule is honesty about outcomes:
 *
 *   ok             — the platform answered; `slots` is the real answer (may be empty)
 *   partial        — some dates answered, some did not
 *   blocked        — the platform refused the server (bot protection / 403 / 429)
 *   error          — network error, timeout, or a response we could not read
 *   unknown_venue  — we do not have a verified identifier for this restaurant
 *
 * Only "ok" with zero slots means "no availability".
 */

export type ExternalStatus = "ok" | "partial" | "blocked" | "error" | "unknown_venue";

export interface ExternalSlot {
  date: string; // YYYY-MM-DD
  time: string; // HH:MM
  partySize: number;
  /** seating area / experience name when the platform gives one */
  label?: string;
}

export interface ExternalCheck {
  status: ExternalStatus;
  slots: ExternalSlot[];
  /** dates that were really answered, when the check covers a range */
  readDates?: string[];
  /** short human explanation for anything other than ok */
  message?: string;
}

export const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/** Classify a non-OK HTTP response from one of these platforms. */
export function classifyHttpFailure(status: number): "blocked" | "error" {
  return status === 401 || status === 403 || status === 429 || status === 503 ? "blocked" : "error";
}

function dedupeSort(slots: ExternalSlot[]): ExternalSlot[] {
  const seen = new Map<string, ExternalSlot>();
  for (const s of slots) {
    const key = `${s.date}|${s.time}`;
    const prev = seen.get(key);
    if (!prev) seen.set(key, s);
    else if (s.label && prev.label && !prev.label.split(" / ").includes(s.label)) prev.label = `${prev.label} / ${s.label}`;
  }
  return [...seen.values()].sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time));
}

// ─── SevenRooms ──────────────────────────────────────────────────────────────
// Public widget endpoint (the one sevenrooms.com/reservations/<slug> itself
// calls). Verified 2026-12 against live venues: exactly 1 or 3 days per request (2 was accepted until 2026-12-25, now 400),
// start_date is MM-DD-YYYY, an unknown slug answers 400 "no venue provided".

export const SEVENROOMS_DAYS_PER_REQUEST = 3;

export function sevenRoomsRangeUrl(venueSlug: string, startDate: string, partySize: number): string {
  const [y, m, d] = startDate.split("-");
  const params = new URLSearchParams({
    venue: venueSlug,
    time_slot: "19:00",
    party_size: String(partySize),
    halo_size_interval: "16", // ±4 hours around 19:00
    start_date: `${m}-${d}-${y}`,
    num_days: String(SEVENROOMS_DAYS_PER_REQUEST),
    channel: "SEVENROOMS_WIDGET",
  });
  return `https://www.sevenrooms.com/api-yoa/availability/widget/range?${params}`;
}

/**
 * Parse a SevenRooms range response. Only instantly bookable times count
 * (type "book" with an access id); "request" entries are waitlist-style
 * requests, not open tables.
 */
export function parseSevenRoomsAvailability(json: unknown, partySize: number): ExternalSlot[] | null {
  const availability = (json as { data?: { availability?: unknown } } | null)?.data?.availability;
  if (!availability || typeof availability !== "object" || Array.isArray(availability)) return null;
  const slots: ExternalSlot[] = [];
  for (const [date, shifts] of Object.entries(availability as Record<string, unknown>)) {
    if (!Array.isArray(shifts)) continue;
    for (const shift of shifts) {
      const times = (shift as { times?: unknown })?.times;
      if (!Array.isArray(times)) continue;
      for (const t of times as Array<Record<string, unknown>>) {
        if (t.type !== "book" || !t.access_persistent_id) continue;
        const iso = typeof t.time_iso === "string" ? t.time_iso : "";
        const m = iso.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})/);
        if (!m) continue;
        const label = typeof t.public_time_slot_description === "string" && t.public_time_slot_description ? t.public_time_slot_description : undefined;
        slots.push({ date: m[1] || date, time: m[2], partySize, ...(label ? { label } : {}) });
      }
    }
  }
  return dedupeSort(slots);
}

/** Opens the venue's search page with party, date and time already filled in (format checked 2026-12-25). */
export function sevenRoomsBookingUrl(venueSlug: string, date?: string, partySize?: number, time?: string): string {
  const params = new URLSearchParams();
  if (date) params.set("date", date);
  if (partySize) params.set("party_size", String(partySize));
  if (time) params.set("start_time", time);
  const qs = params.toString();
  return `https://www.sevenrooms.com/explore/${encodeURIComponent(venueSlug)}/reservations/create/search${qs ? `?${qs}` : ""}`;
}

/**
 * DoorDash's reservation pages are SevenRooms venues under the same slug
 * (seen on several restaurants' own "Reserve" links).
 */
export const ON_DOORDASH = new Set(["thecornerstore", "pearlbox", "450wbroadway", "theeightysix", "cafecharmant"]);

export function doorDashReservationUrl(venueSlug: string): string {
  return `https://www.doordash.com/reservations/r/${encodeURIComponent(venueSlug)}`;
}

// ─── OpenTable ───────────────────────────────────────────────────────────────
// OpenTable sits behind bot protection that usually refuses datacenter IPs.
// This check is best-effort and frequently comes back "blocked"; the app then
// offers a deep link and OpenTable's own availability alerts instead.

export function openTableAvailabilityUrl(rid: number, date: string, partySize: number): string {
  const params = new URLSearchParams({
    rid: String(rid),
    partySize: String(partySize),
    startTime: `${date}T17:00:00`,
    endTime: `${date}T22:00:00`,
    attribution: String(rid),
    lang: "en-US",
  });
  return `https://www.opentable.com/restref/api/availability?${params}`;
}

/** Parse an OpenTable availability response for one date. null = unrecognised shape. */
export function parseOpenTableAvailability(json: unknown, date: string, partySize: number): ExternalSlot[] | null {
  if (!json || typeof json !== "object") return null;
  const obj = json as Record<string, unknown>;
  const list = Array.isArray(obj.availability) ? obj.availability : Array.isArray(obj.slots) ? obj.slots : null;
  if (!list) return null;
  const slots: ExternalSlot[] = [];
  for (const entry of list as Array<Record<string, unknown>>) {
    const dt = [entry.datetime, entry.dateTime, entry.time, entry.startTime].find((v) => typeof v === "string") as string | undefined;
    if (!dt) continue;
    const full = dt.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/);
    const timeOnly = dt.match(/^(\d{2}:\d{2})/);
    if (full) slots.push({ date: full[1], time: full[2], partySize });
    else if (timeOnly) slots.push({ date, time: timeOnly[1], partySize });
  }
  return dedupeSort(slots);
}

export function openTableRestaurantUrl(slug: string, date?: string, time?: string, partySize?: number): string {
  const base = `https://www.opentable.com/r/${encodeURIComponent(slug)}`;
  if (!date) return base;
  const params = new URLSearchParams({ covers: String(partySize ?? 2), dateTime: `${date}T${time ?? "19:00"}` });
  return `${base}?${params}`;
}

/** Roll per-date outcomes up into one status for a restaurant. */
export function summariseDateOutcomes(
  outcomes: Array<{ ok: true; slots: ExternalSlot[] } | { ok: false; reason: "blocked" | "error" }>,
): ExternalCheck {
  const ok = outcomes.filter((o): o is { ok: true; slots: ExternalSlot[] } => o.ok);
  const failed = outcomes.length - ok.length;
  const slots = dedupeSort(ok.flatMap((o) => o.slots));
  if (outcomes.length === 0) return { status: "ok", slots: [] };
  if (failed === 0) return { status: "ok", slots };
  const blocked = outcomes.some((o) => !o.ok && o.reason === "blocked");
  if (ok.length === 0) {
    return blocked
      ? { status: "blocked", slots: [], message: "The platform refused the server's requests (bot protection)." }
      : { status: "error", slots: [], message: "The platform could not be reached or sent an unreadable answer." };
  }
  return { status: "partial", slots, message: `${failed} of ${outcomes.length} date checks failed.` };
}

/** Where to send someone to look at (and book) a restaurant on its own platform. */
export function platformLinks(
  r: { reservationMethod: string; name: string; openTableSlug: string | null; sevenRoomsVenueId: string | null; website: string | null },
  partySize: number,
): Array<{ label: string; url: string }> {
  if (r.reservationMethod === "opentable") {
    return [
      r.openTableSlug
        ? { label: "OpenTable", url: openTableRestaurantUrl(r.openTableSlug) }
        : { label: "Search OpenTable", url: `https://www.opentable.com/s?term=${encodeURIComponent(`${r.name} New York`)}` },
    ];
  }
  if (r.reservationMethod === "sevenrooms" && r.sevenRoomsVenueId) {
    return [
      { label: "SevenRooms", url: sevenRoomsBookingUrl(r.sevenRoomsVenueId, undefined, partySize) },
      ...(ON_DOORDASH.has(r.sevenRoomsVenueId) ? [{ label: "DoorDash", url: doorDashReservationUrl(r.sevenRoomsVenueId) }] : []),
    ];
  }
  return r.website ? [{ label: "Website", url: r.website }] : [];
}
