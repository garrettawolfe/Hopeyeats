/**
 * The snipe loop: poll a few restaurant × date pairs around a drop time and
 * book the first acceptable slot — at most once.
 *
 * Safety properties (each has a test):
 *  - Never books a slot outside the requested times ± radius.
 *  - Never books when the account already has that venue+date, or another
 *    reservation in the same meal period on that date.
 *  - Books at most one table per run.
 *  - Refuses to run when the account's reservations cannot be read, and
 *    re-reads them immediately before booking.
 *  - If a booking request's outcome is unknown (timeout / 5xx), the run stops:
 *    nothing else is booked, whatever the reservation list says.
 *  - A blocked or failed availability check is counted as such, never as
 *    "no tables".
 *
 * All I/O goes through `deps`, so tests run it with fakes and a fake clock.
 */

import type { AvailabilitySlot, FindResult } from "@/lib/resyApi";
import type { BookingResult, ReservationLookup, SlotDetails, SlotDetailsError } from "@/lib/resyBooking";
import { getMealPeriod } from "@/lib/resyBooking";
import { rankSlots } from "@/lib/slotSelection";

export interface SnipeTarget {
  id: string;
  name: string;
  resyVenueId: number;
  resyUrl: string;
}

export interface SnipeParams {
  targets: SnipeTarget[];
  dates: string[];
  preferredTimes: string[];
  timeRadius: number;
  partySize: number;
  authToken: string;
  paymentMethodId: number;
  /** Start polling at this instant (ms). The loop waits until then. */
  startAtMs: number;
  /** Stop polling at this instant (ms). */
  deadlineMs: number;
}

export interface SnipeDeps {
  find: (venueId: number, date: string, partySize: number, authToken: string) => Promise<FindResult>;
  parse: (result: FindResult & { ok: true }, target: SnipeTarget, partySize: number) => AvailabilitySlot[];
  details: (authToken: string, configToken: string, date: string, partySize: number) => Promise<SlotDetails | SlotDetailsError>;
  book: (authToken: string, bookToken: string, paymentMethodId: number) => Promise<BookingResult>;
  /** Must bypass caches when `fresh` is true. */
  reservations: (authToken: string, fresh: boolean) => Promise<ReservationLookup>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Called after the pre-drop wait and every few seconds; return true to stop (e.g. the snipe was cancelled). */
  shouldAbort?: () => Promise<boolean>;
  /**
   * Take the shared lock for booking this account on this date. Returns false
   * while another snipe, auto-book or a tap holds it, or left it unresolved.
   */
  claimDate: (date: string) => Promise<boolean>;
  /** Report how the booking request ended, so the lock is kept or freed. */
  settleDate: (date: string, outcome: "booked" | "uncertain" | "rejected") => Promise<void>;
  log?: (msg: string) => void;
}

export interface SnipeBooking {
  restaurantId: string;
  restaurantName: string;
  date: string;
  time: string;
  reservationId?: string;
}

export interface SnipeOutcome {
  booked: boolean;
  booking?: SnipeBooking;
  /** true when a booking request was sent and we could not confirm either way */
  uncertain?: boolean;
  attempts: number;
  elapsedMs: number;
  counts: {
    checksOk: number;
    checksBlocked: number;
    checksRateLimited: number;
    checksFailed: number;
    venueNotFound: number;
    slotsSeen: number;
    slotsAcceptable: number;
    detailsFailed: number;
    bookFailed: number;
  };
  /** One human-readable line, honest about why nothing was booked. */
  summary: string;
}

const POLL_PAUSE_MS = 300;
/** New dates go in the first seconds; after that, ease off so Resy does not start refusing. */
const FAST_PHASE_MS = 20_000;
const SLOW_POLL_PAUSE_MS = 1500;
const BUSY_DATE_RETRY_MS = 1000;
const STAGGER_MS = 150;
const MAX_DETAILS_PER_ROUND = 3;
const ABORT_CHECK_EVERY_MS = 5000;

function describeNoBooking(o: SnipeOutcome["counts"], attempts: number, elapsedMs: number): string {
  const secs = Math.round(elapsedMs / 1000);
  const totalChecks = o.checksOk + o.checksBlocked + o.checksRateLimited + o.checksFailed + o.venueNotFound;
  if (totalChecks === 0) return `No booking — the run ended before any availability check (${secs}s).`;
  if (o.checksOk === 0) {
    if (o.venueNotFound === totalChecks) return "No booking — Resy does not recognise this venue id (check the restaurant data).";
    if (o.checksBlocked > 0) return `No booking — every availability check was refused by Resy's bot protection (${o.checksBlocked} of ${totalChecks}). No tables were ever seen.`;
    if (o.checksRateLimited > 0) return `No booking — Resy rate-limited every check (${o.checksRateLimited}). No tables were ever seen.`;
    return `No booking — all ${totalChecks} availability checks failed (network/unknown errors).`;
  }
  const blockedNote = o.checksBlocked + o.checksRateLimited + o.checksFailed > 0
    ? ` ${o.checksBlocked + o.checksRateLimited + o.checksFailed} of ${totalChecks} checks failed.`
    : "";
  if (o.slotsSeen === 0) return `No booking — no tables appeared in ${attempts} polls over ${secs}s.${blockedNote}`;
  if (o.slotsAcceptable === 0) return `No booking — tables appeared (${o.slotsSeen} sightings) but none within your times.${blockedNote}`;
  return `No booking — matching tables appeared but were taken first (${o.detailsFailed} lost at hold, ${o.bookFailed} at booking) in ${attempts} polls over ${secs}s.${blockedNote}`;
}

export async function runSnipe(params: SnipeParams, deps: SnipeDeps): Promise<SnipeOutcome> {
  const log = deps.log ?? (() => {});
  const counts: SnipeOutcome["counts"] = {
    checksOk: 0, checksBlocked: 0, checksRateLimited: 0, checksFailed: 0, venueNotFound: 0,
    slotsSeen: 0, slotsAcceptable: 0, detailsFailed: 0, bookFailed: 0,
  };
  const startedAt = deps.now();
  let attempts = 0;
  const finish = (partial: Partial<SnipeOutcome> & { summary: string }): SnipeOutcome => ({
    booked: false,
    attempts,
    elapsedMs: deps.now() - startedAt,
    counts,
    ...partial,
  });

  if (params.preferredTimes.length === 0) {
    return finish({ summary: "Not run — no dining times were selected." });
  }

  // ── Before the drop: what does the account already hold? ──────────────────
  // Unattended booking is refused unless Resy has actually told us.
  let lookup = await deps.reservations(params.authToken, true);
  for (let i = 0; i < 2 && !lookup.known; i++) {
    await deps.sleep(1500);
    lookup = await deps.reservations(params.authToken, true);
  }
  if (!lookup.known) {
    return finish({ summary: "Not run — your existing Resy reservations could not be read, so the snipe would not risk a double booking." });
  }
  const conflictsWith = (venueId: number, date: string, time: string): string | null => {
    for (const r of lookup.reservations) {
      if (r.date !== date) continue;
      if (r.venueId === venueId) return `already booked at ${r.venue || "this restaurant"} on ${date}`;
      if (!r.time || getMealPeriod(r.time) === getMealPeriod(time)) {
        return `already have ${getMealPeriod(time)} at ${r.venue || "another restaurant"} on ${date}`;
      }
    }
    return null;
  };

  let pairs = params.targets.flatMap((target) => params.dates.map((date) => ({ target, date })));
  const skipped: string[] = [];
  pairs = pairs.filter(({ target, date }) => {
    // A pair is pointless if every requested time already conflicts.
    const reasons = params.preferredTimes.map((t) => conflictsWith(target.resyVenueId, date, t));
    if (reasons.every((r) => r !== null)) {
      skipped.push(`${target.name} ${date}: ${reasons[0]}`);
      return false;
    }
    return true;
  });
  if (pairs.length === 0) {
    return finish({ summary: `Not run — ${skipped[0] ?? "nothing to snipe"}.` });
  }

  // ── Wait for the drop ─────────────────────────────────────────────────────
  const wait = params.startAtMs - deps.now();
  if (wait > 0) {
    log(`waiting ${Math.round(wait / 1000)}s for the drop`);
    await deps.sleep(wait);
  }

  if (deps.shouldAbort && (await deps.shouldAbort())) {
    return finish({ summary: "Stopped — the snipe was cancelled." });
  }

  const failedTokens = new Set<string>();
  let unreadableRounds = 0;
  let dateBusy: string | null = null;
  /** dates another booking holds → when to try them again, so they do not crowd out free dates */
  const busyUntil = new Map<string, number>();
  let lastAbortCheck = deps.now();

  while (deps.now() < params.deadlineMs) {
    attempts++;

    if (deps.shouldAbort && deps.now() - lastAbortCheck >= ABORT_CHECK_EVERY_MS) {
      lastAbortCheck = deps.now();
      if (await deps.shouldAbort()) {
        return finish({ summary: "Stopped — the snipe was cancelled." });
      }
    }

    // Poll every pair, slightly staggered.
    const results = await Promise.all(
      pairs.map(async ({ target, date }, idx) => {
        if (idx > 0) await deps.sleep(idx * STAGGER_MS);
        let result: FindResult;
        try {
          result = await deps.find(target.resyVenueId, date, params.partySize, params.authToken);
        } catch {
          result = { ok: false, reason: "error" };
        }
        return { target, date, result };
      }),
    );

    type Candidate = { slot: AvailabilitySlot; target: SnipeTarget; date: string };
    const candidates: Candidate[] = [];
    for (const { target, date, result } of results) {
      if (!result.ok) {
        if (result.reason === "blocked") counts.checksBlocked++;
        else if (result.reason === "rate_limited") counts.checksRateLimited++;
        else if (result.reason === "venue_not_found") counts.venueNotFound++;
        else counts.checksFailed++;
        continue;
      }
      counts.checksOk++;
      const slots = deps.parse(result, target, params.partySize);
      counts.slotsSeen += slots.length;
      for (const slot of slots) {
        if (!slot.configToken || failedTokens.has(slot.configToken)) continue;
        // Use the slot's own date: never trust that Resy echoed the one we asked for.
        if (slot.date !== date) continue;
        candidates.push({ slot, target, date });
      }
    }

    // Keep only slots inside the requested times, best first, minus conflicts.
    const ranked = rankSlots(
      candidates.map((c) => ({ ...c, time: c.slot.time })),
      params.preferredTimes,
      params.timeRadius,
    ).filter((c) => conflictsWith(c.target.resyVenueId, c.date, c.slot.time) === null && deps.now() >= (busyUntil.get(c.date) ?? 0));
    counts.slotsAcceptable += ranked.length;

    if (ranked.length > 0) {
      const top = ranked.slice(0, MAX_DETAILS_PER_ROUND);
      log(`poll ${attempts}: ${ranked.length} acceptable slot(s), best ${top[0].target.name} ${top[0].date} ${top[0].slot.time}`);

      // Request holds for the best few and, at the same time, re-read the account's
      // reservations: another snipe, the Worker or the user may have booked since
      // the pre-drop check. Then book strictly one at a time.
      const [held, fresh] = await Promise.all([
        Promise.all(
          top.map(async (c) => {
            try {
              return { c, details: await deps.details(params.authToken, c.slot.configToken, c.date, params.partySize) };
            } catch (err) {
              return { c, details: { error: err instanceof Error ? err.message : "details error" } as SlotDetailsError };
            }
          }),
        ),
        deps.reservations(params.authToken, true).then((r) => (r.known ? r : deps.reservations(params.authToken, true))),
      ]);
      if (!fresh.known) {
        // Never book blind, but one bad answer must not end the snipe either.
        unreadableRounds++;
        await deps.sleep(POLL_PAUSE_MS);
        continue;
      }
      lookup = fresh;
      let conflictSeen: string | null = null;

      for (const { c, details } of held) {
        if ("error" in details) {
          counts.detailsFailed++;
          failedTokens.add(c.slot.configToken);
          continue;
        }
        const conflict = conflictsWith(c.target.resyVenueId, c.date, c.slot.time);
        if (conflict) {
          conflictSeen = conflict;
          continue;
        }
        if (!(await deps.claimDate(c.date))) {
          // Another booking for this evening is in flight. It may yet be refused, so keep polling.
          dateBusy = c.date;
          busyUntil.set(c.date, deps.now() + BUSY_DATE_RETRY_MS);
          continue;
        }

        const result = await deps.book(params.authToken, details.bookToken, params.paymentMethodId);
        await deps.settleDate(c.date, result.success ? "booked" : result.uncertain ? "uncertain" : "rejected");
        if (result.success) {
          return finish({
            booked: true,
            booking: {
              restaurantId: c.target.id,
              restaurantName: c.target.name,
              date: c.date,
              time: c.slot.time,
              reservationId: result.reservationId,
            },
            summary: `Booked ${c.target.name} on ${c.date} at ${c.slot.time} (poll ${attempts}).`,
          });
        }

        failedTokens.add(c.slot.configToken);

        if (result.uncertain) {
          // The request may have gone through. Look once for confirmation, but
          // never book anything else in this run: Resy's list can lag, so its
          // absence there is not proof.
          const after = await deps.reservations(params.authToken, true);
          const landed = after.known ? after.reservations.find((r) => r.venueId === c.target.resyVenueId && r.date === c.date) : undefined;
          if (landed) {
            await deps.settleDate(c.date, "booked");
            return finish({
              booked: true,
              booking: {
                restaurantId: c.target.id,
                restaurantName: c.target.name,
                date: c.date,
                time: landed.time || c.slot.time,
                reservationId: landed.reservationId || undefined,
              },
              summary: `Booked ${c.target.name} on ${c.date} at ${landed.time || c.slot.time} (confirmed from your reservations after an unclear response).`,
            });
          }
          return finish({
            uncertain: true,
            summary: `Stopped — a booking request for ${c.target.name} ${c.date} ${c.slot.time} got no clear answer (${result.error ?? "no response"}). It may or may not have gone through: check Resy now.`,
          });
        }

        counts.bookFailed++;
      }

      if (conflictSeen) {
        pairs = pairs.filter(({ target, date }) => params.preferredTimes.some((t) => conflictsWith(target.resyVenueId, date, t) === null));
        if (pairs.length === 0) {
          return finish({ summary: `Stopped — ${conflictSeen} (booked elsewhere while this snipe was running).` });
        }
      }
    }

    if (deps.now() < params.deadlineMs) {
      // Back off harder when Resy is refusing us; hammering a block makes it worse.
      const allRefused = results.every((r) => !r.result.ok && (r.result.reason === "blocked" || r.result.reason === "rate_limited"));
      const slow = allRefused || deps.now() - params.startAtMs > FAST_PHASE_MS;
      await deps.sleep(slow ? SLOW_POLL_PAUSE_MS : POLL_PAUSE_MS);
    }
  }

  const elapsedMs = deps.now() - startedAt;
  if (dateBusy) {
    return finish({ summary: `No booking — another booking for ${dateBusy} on this Resy account was in progress, was just made, or never got a clear answer. Check Resy.` });
  }
  if (unreadableRounds > 0) {
    return finish({ summary: `No booking — tables appeared, but your existing reservations could not be read just before booking (${unreadableRounds} time${unreadableRounds === 1 ? "" : "s"}), so nothing was booked.` });
  }
  return finish({ summary: describeNoBooking(counts, attempts, elapsedMs) });
}
