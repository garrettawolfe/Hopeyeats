import { createHash } from "node:crypto";
import { restaurants } from "@/data/restaurants";
import { requireSession } from "@/lib/auth";
import { accountKeyFor, bookingLock, type BookingLock } from "@/lib/bookingLock";
import { addDays, nyDateString } from "@/lib/nyTime";
import {
  checkVenueAvailability,
  fetchVenueCalendar,
  getForwardDates,
  getPollDiagnostics,
  getRateLimitStats,
  hasValidCookies,
  isQuietHours,
  markPollSuccess,
  resetConsecutiveErrors,
  resetPollDiagnostics,
  resolveVenueId,
  warmUpImperva,
  type CheckFailure,
  type VenueCheck,
} from "@/lib/resyApi";
import {
  bookReservation,
  getSlotDetails,
  hasTimeConflict,
  invalidateReservationCache,
  lookupExistingReservations,
  validateResyToken,
} from "@/lib/resyBooking";
import {
  createMonitorState,
  formatPollSummary,
  updateSnapshot,
  type MonitoredRestaurant,
  type MonitorPollResult,
  type MonitorState,
  type SerializableSlotDiff,
} from "@/lib/resyMonitor";
import { monitoringPausedUntil, oneAtATime, recordAccepted, recordRefused } from "@/lib/resyPace";
import { sanitizeNotificationConfig, sendNotifications, type NotificationConfig } from "@/lib/notifications";
import { filterDatesByPreference, slotEligibleForAutoBook, slotMatchesFilters, type TimeFilters } from "@/lib/slotFilters";

export const maxDuration = 120;

// ─── Per-client state ────────────────────────────────────────────────────────
// Each browser tab has its own diff state, so one device never "uses up" the
// new-slot signal of another. Bounded and expired.

const MAX_STATES = 40;
const STATE_TTL_MS = 2 * 60 * 60 * 1000;
const states = new Map<string, MonitorState>();

function stateFor(key: string): MonitorState {
  const now = Date.now();
  for (const [k, s] of states) {
    if (now - s.lastUsedAt > STATE_TTL_MS) states.delete(k);
  }
  let state = states.get(key);
  if (!state) {
    if (states.size >= MAX_STATES) {
      const oldest = [...states.entries()].sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt)[0];
      if (oldest) states.delete(oldest[0]);
    }
    state = createMonitorState();
    states.set(key, state);
  }
  state.lastUsedAt = now;
  return state;
}

/** Venue ids resolved at runtime for restaurants whose id is not in the data file. */
const venueIdCache = new Map<string, number>();
const venueResolutionFailed = new Set<string>();

/**
 * Accounts with an auto-book pass in flight. Two tabs (or two devices) polling
 * with the same Resy account must not both try to book the same new table.
 */
const autoBookInFlight = new Set<string>();

/** Push-channel dedupe across tabs/devices: "<channel>|<slotId>" → sent at. */
const pushSent = new Map<string, number>();
const PUSH_DEDUPE_MS = 10 * 60 * 1000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const MAX_FIND_DATES_PER_VENUE = 4;
const MAX_WINDOW_DAYS = 45;
const STALLED_CLIENT_MS = 10_000;

/**
 * Check one restaurant: ask the calendar which days in the booking window have
 * inventory, then fetch slots for the first few of those days. If the calendar
 * cannot be read, fall back to looking at the nearest preferred days directly.
 */
interface RestaurantCheck extends VenueCheck {
  windowEnd?: string | null;
  /** dates for which `slots` is the full current answer */
  authoritativeDates: string[];
  /** dates the calendar reports as available that were not opened this poll */
  moreAvailableDates: string[];
}

async function checkRestaurant(
  restaurant: MonitoredRestaurant,
  partySize: number,
  authToken: string | undefined,
  filters: TimeFilters | undefined,
  maxDates: number,
): Promise<RestaurantCheck> {
  const today = nyDateString();
  // Always ask for the widest range: Resy only returns days that are actually open for booking,
  // so this does not depend on the advance-window number in the data file being right.
  const windowDays = MAX_WINDOW_DAYS;
  const windowEndDate = addDays(today, windowDays);
  let calendar = await fetchVenueCalendar(restaurant.resyVenueId, today, windowEndDate, partySize, authToken);
  if (!calendar.ok && calendar.reason === "error") {
    // Resy's calendar endpoint fails intermittently with a 500; one retry usually succeeds.
    await delay(350);
    calendar = await fetchVenueCalendar(restaurant.resyVenueId, today, windowEndDate, partySize, authToken);
  }

  if (!calendar.ok) {
    if (calendar.reason === "venue_not_found" || calendar.reason === "rate_limited" || calendar.reason === "blocked") {
      return { slots: [], status: "failed", failure: calendar.reason, datesChecked: 0, datesFailed: 0, okDates: [], authoritativeDates: [], moreAvailableDates: [] };
    }
    // Calendar had a persistent error: look at the nearest preferred days directly.
    const fallbackDates = filterDatesByPreference(getForwardDates(Math.min(windowDays + 1, 14)), filters).slice(0, maxDates);
    const direct = await checkVenueAvailability(
      restaurant.resyVenueId, restaurant.name, restaurant.resyUrl, fallbackDates, partySize, authToken, maxDates,
    );
    // The window was not fully covered, so a clean result is still only partial.
    return {
      ...direct,
      status: direct.status === "ok" ? "partial" : direct.status,
      failure: direct.failure ?? "error",
      authoritativeDates: direct.okDates,
      moreAvailableDates: [],
    };
  }

  const wanted = filterDatesByPreference(calendar.availableDates, filters);
  const toFetch = wanted.slice(0, maxDates);
  const notFetched = wanted.slice(maxDates);
  // Days the calendar covers that are not "available" have no tables: that is a full answer for them.
  const availableSet = new Set(calendar.availableDates);
  const soldOutDates = calendar.scheduledDates.filter((d) => !availableSet.has(d));

  if (toFetch.length === 0) {
    // Whole window read in one call; nothing bookable on the days the user wants.
    return {
      slots: [], status: "ok", datesChecked: calendar.scheduledDates.length, datesFailed: 0, okDates: [],
      windowEnd: calendar.lastCalendarDay, authoritativeDates: calendar.scheduledDates, moreAvailableDates: [],
    };
  }
  const detail = await checkVenueAvailability(
    restaurant.resyVenueId, restaurant.name, restaurant.resyUrl, toFetch, partySize, authToken, maxDates,
  );
  return {
    ...detail,
    // Dates beyond the per-poll limit are reported separately (moreAvailableDates), not as a failure.
    datesChecked: calendar.scheduledDates.length,
    windowEnd: calendar.lastCalendarDay,
    authoritativeDates: [...soldOutDates, ...detail.okDates],
    moreAvailableDates: notFetched,
  };
}

/**
 * POST /api/resy-monitor
 *
 * Streams NDJSON: progress, result, activity, booking, done.
 * Every `result` carries a `status` — "failed" means the restaurant could not
 * be checked, which is different from "checked, nothing available".
 */
export async function POST(request: Request) {
  const session = requireSession(request);
  if (!session.ok) return session.response;

  let autoBookLock: string | null = null;
  const releaseAutoBookLock = () => {
    if (autoBookLock) autoBookInFlight.delete(autoBookLock);
    autoBookLock = null;
  };

  try {
    const body = (await request.json().catch(() => ({}))) as {
      clientId?: string;
      restaurantIds?: string[];
      partySize?: number;
      reset?: boolean;
      notifications?: NotificationConfig;
      authToken?: string;
      autoBookIds?: string[];
      timeFilters?: TimeFilters;
      /** the user's real booking preferences; never the temporary brunch view */
      autoBookFilters?: TimeFilters;
      dateLimits?: Record<string, number>;
    };
    const { restaurantIds, reset = false, authToken, autoBookIds, timeFilters, dateLimits } = body;
    const partySize = Number.isInteger(body.partySize) && body.partySize! >= 1 && body.partySize! <= 10 ? body.partySize! : 2;
    const clientId = typeof body.clientId === "string" && /^[\w-]{1,64}$/.test(body.clientId) ? body.clientId : "default";
    const stateKey = `${session.userKey}:${clientId}:${partySize}`;
    const notificationConfig = sanitizeNotificationConfig(body.notifications);

    if (reset) {
      states.delete(stateKey);
      return new Response(
        JSON.stringify({ type: "done", pollResult: { message: "Monitor state reset.", pollCount: 0 } }) + "\n",
        { headers: { "Content-Type": "application/x-ndjson" } },
      );
    }
    const monitorState = stateFor(stateKey);

    // Resolve venue ids that are missing from the data file (once per process).
    const needsResolution = restaurants.filter(
      (r) =>
        r.resyVenueId === null && r.resyUrl !== null &&
        (!restaurantIds || restaurantIds.includes(r.id)) &&
        !venueIdCache.has(r.id) && !venueResolutionFailed.has(r.id),
    );
    for (const r of needsResolution.slice(0, 5)) {
      const venueId = await resolveVenueId(r.resyUrl!);
      if (venueId) venueIdCache.set(r.id, venueId);
      else venueResolutionFailed.add(r.id);
      await delay(300);
    }

    const monitorable = restaurants
      .filter((r) => r.resyUrl !== null && (r.reservationMethod === "resy" || r.reservationMethod === "both"))
      .map((r) => ({ ...r, effectiveVenueId: r.resyVenueId ?? venueIdCache.get(r.id) ?? null }));

    const requested = restaurantIds ? monitorable.filter((r) => restaurantIds.includes(r.id)) : monitorable;
    const unresolved = requested.filter((r) => r.effectiveVenueId === null);
    const targets = requested.filter((r) => r.effectiveVenueId !== null);

    const quiet = isQuietHours();
    const monitored: MonitoredRestaurant[] = targets.map((r) => ({
      id: r.id,
      name: r.name,
      resyVenueId: r.effectiveVenueId!,
      resyUrl: r.resyUrl!,
      advanceDays: r.advanceDays,
    }));

    // Auto-book needs a validated Resy login with a card. Nothing is cached per
    // server: this is the caller's own token, checked on this request.
    const wantsAutoBook = Boolean(authToken && autoBookIds && autoBookIds.length > 0);
    let autoBook: { authToken: string; paymentMethodId: number; lock: BookingLock } | null = null;
    let autoBookProblem: string | null = null;
    if (wantsAutoBook) {
      const accountKey = createHash("sha256").update(authToken!).digest("hex");
      if (monitoringPausedUntil() !== null) {
        autoBookProblem = "Resy is refusing this server, so checks are paused";
      } else if (autoBookInFlight.has(accountKey)) {
        autoBookProblem = "another tab or device is already auto-booking for this Resy account";
      } else {
        autoBookInFlight.add(accountKey);
        autoBookLock = accountKey;
        const validated = await validateResyToken(authToken!).catch(() => ({ error: "validation failed", invalid: false as const }));
        if ("error" in validated) autoBookProblem = `Resy login could not be confirmed (${validated.error})`;
        else if (validated.paymentMethodId == null) autoBookProblem = "Resy account has no payment method";
        else if (!validated.accountId) autoBookProblem = "Resy did not say which account this login belongs to, so a double booking could not be ruled out";
        else autoBook = { authToken: authToken!, paymentMethodId: validated.paymentMethodId, lock: bookingLock(accountKeyFor(validated.accountId)) };
      }
    }

    const pollNum = monitorState.pollCount + 1;
    console.log(`[Poll #${pollNum}] ${monitored.length} restaurants | party=${partySize} | auth=${!!authToken} | autoBook=${autoBook ? autoBookIds!.length : 0}`);

    const encoder = new TextEncoder();
    const stream = new TransformStream();
    const writer = stream.writable.getWriter();
    // Nothing may be booked for a page that has been closed, so notice it at once.
    let clientGone = request.signal.aborted;
    const leave = () => { clientGone = true; };
    request.signal.addEventListener("abort", leave);
    writer.closed.catch(leave);
    const write = async (data: unknown) => {
      if (clientGone) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // A client that stops reading must not hold up everyone else's polls.
        const stalled = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("client stalled")), STALLED_CLIENT_MS); });
        await Promise.race([writer.write(encoder.encode(JSON.stringify(data) + "\n")), stalled]);
      } catch {
        clientGone = true;
        writer.abort().catch(() => {});
      } finally {
        clearTimeout(timer);
      }
    };

    const processAsync = async () => {
      if (clientGone) {
        await writer.abort().catch(() => {});
        return;
      }
      const diffs: SerializableSlotDiff[] = [];
      const pollStart = Date.now();
      const TIME_BUDGET_MS = 100_000;
      let processedCount = 0;
      let consecutiveRefusedBatches = 0;
      let autoBookHalted = false;

      resetConsecutiveErrors();
      resetPollDiagnostics();
      const paused = monitoringPausedUntil() !== null;
      if (paused) console.log(`[Poll #${pollNum}] skipped — monitoring is paused after Resy refused this server`);
      else await warmUpImperva();

      if (autoBookProblem) {
        await write({ type: "autobook_unavailable", reason: autoBookProblem });
      }
      for (const r of unresolved) {
        const failed: SerializableSlotDiff = {
          restaurant: { id: r.id, name: r.name, resyVenueId: 0, resyUrl: r.resyUrl!, advanceDays: r.advanceDays },
          currentSlots: [], newSlots: [], droppedSlots: [], totalAvailable: 0,
          checkedAt: new Date().toISOString(), status: "failed", failure: "venue_not_found",
        };
        diffs.push(failed);
        await write({ type: "result", diff: failed });
      }

      const BATCH_SIZE = hasValidCookies() ? 2 : 1;

      for (let batchStart = 0; batchStart < monitored.length; batchStart += BATCH_SIZE) {
        if (clientGone || paused) break;
        if (Date.now() - pollStart > TIME_BUDGET_MS) {
          console.warn(`[Poll #${pollNum}] time budget hit after ${processedCount}/${monitored.length}`);
          break;
        }
        // Stop pushing when Resy is plainly refusing us; the rest are reported as not checked.
        if (consecutiveRefusedBatches >= 2) {
          console.warn(`[Poll #${pollNum}] stopping early — Resy refused ${consecutiveRefusedBatches} batches in a row`);
          break;
        }

        const batch = monitored.slice(batchStart, batchStart + BATCH_SIZE);
        resetConsecutiveErrors();

        await write({
          type: "progress",
          restaurant: batch.map((r) => r.name).join(", "),
          index: processedCount,
          total: monitored.length,
        });

        const batchResults = await Promise.all(
          batch.map(async (restaurant): Promise<SerializableSlotDiff> => {
            const maxDates = Math.min(Math.max(dateLimits?.[restaurant.id] ?? 2, 1), MAX_FIND_DATES_PER_VENUE);
            let check: RestaurantCheck;
            try {
              check = await checkRestaurant(restaurant, partySize, authToken, timeFilters, quiet ? Math.min(maxDates, 2) : maxDates);
            } catch {
              check = { slots: [], status: "failed", failure: "error", datesChecked: 0, datesFailed: 0, okDates: [], authoritativeDates: [], moreAvailableDates: [] };
            }

            if (check.status === "failed") {
              // Do NOT touch the snapshot: we learned nothing about availability.
              const snapshot = monitorState.snapshots.get(restaurant.id);
              const known = snapshot ? Array.from(snapshot.slots.values()) : [];
              return {
                restaurant,
                currentSlots: known,
                newSlots: [],
                droppedSlots: [],
                totalAvailable: known.length,
                checkedAt: snapshot?.checkedAt ?? new Date().toISOString(),
                status: "failed",
                failure: (check.failure ?? "error") as CheckFailure,
              };
            }

            // The answer is complete unless some date could not be read; dates we
            // deliberately did not open are listed in moreAvailableDates instead.
            const diff = updateSnapshot(monitorState, restaurant, check.slots, {
              complete: check.status === "ok" && check.moreAvailableDates.length === 0,
              authoritativeDates: check.authoritativeDates,
              unopenedDates: check.moreAvailableDates,
            });
            const snapshot = monitorState.snapshots.get(restaurant.id)!;
            // Slots remembered for dates we did not open this poll are only "last known";
            // drop them once the calendar no longer lists the date at all.
            const stillListed = new Set([...check.authoritativeDates, ...check.moreAvailableDates]);
            for (const [id, slot] of snapshot.slots) {
              if (check.windowEnd !== undefined && !stillListed.has(slot.date)) {
                snapshot.slots.delete(id);
                snapshot.slotIds.delete(id);
              }
            }
            return {
              restaurant,
              currentSlots: Array.from(snapshot.slots.values()),
              newSlots: diff.newSlots,
              droppedSlots: diff.droppedSlots,
              totalAvailable: snapshot.slots.size,
              checkedAt: diff.checkedAt,
              status: check.status,
              ...(check.failure ? { failure: check.failure } : {}),
              datesChecked: check.datesChecked,
              windowEnd: check.windowEnd ?? null,
              ...(check.moreAvailableDates.length > 0 ? { moreAvailableDates: check.moreAvailableDates } : {}),
            };
          }),
        );

        const refused = batchResults.every((r) => r.status === "failed" && (r.failure === "blocked" || r.failure === "rate_limited"));
        consecutiveRefusedBatches = refused ? consecutiveRefusedBatches + 1 : 0;

        for (const serialized of batchResults) {
          diffs.push(serialized);
          processedCount++;
          await write({ type: "result", diff: serialized });
          if (serialized.status !== "failed" && serialized.totalAvailable > 0) {
            await write({
              type: "activity",
              restaurant: serialized.restaurant.name,
              restaurantId: serialized.restaurant.id,
              slotCount: serialized.totalAvailable,
              newCount: serialized.newSlots.length,
            });
          }
        }

        // ── Auto-book (one table per restaurant, only inside the user's windows) ──
        if (autoBook) {
          for (const serialized of batchResults) {
            if (clientGone) break;
            if (!autoBookIds!.includes(serialized.restaurant.id)) continue;
            if (serialized.status === "failed") continue;

            const candidates = serialized.currentSlots.filter((slot) => slotEligibleForAutoBook(slot, body.autoBookFilters));
            if (candidates.length === 0) continue;

            // Unattended booking needs to KNOW what the account already holds.
            if (autoBookHalted) continue;
            // Always Resy's current answer, never a cached one: the user may have booked elsewhere.
            const lookup = await lookupExistingReservations(autoBook.authToken, { fresh: true });
            if (!lookup.known) {
              await write({
                type: "booking", restaurant: serialized.restaurant.name, restaurantId: serialized.restaurant.id,
                date: candidates[0].date, time: candidates[0].time, success: false,
                error: "Skipped — could not read your existing Resy reservations, so auto-book will not risk a double booking.",
              });
              continue;
            }
            const today = nyDateString();
            const already = lookup.reservations.find((r) => r.venueId === serialized.restaurant.resyVenueId && r.date >= today);
            if (already) {
              // Already holding a table here: auto-book for this restaurant is done.
              await write({
                type: "autobook_done", restaurantId: serialized.restaurant.id, restaurant: serialized.restaurant.name,
                date: already.date, time: already.time,
              });
              continue;
            }

            const nonConflicting = candidates.filter((slot) => !hasTimeConflict(lookup.reservations, slot.date, slot.time));
            if (nonConflicting.length === 0) continue;

            // New openings first, then earliest.
            const newIds = new Set(serialized.newSlots.map((s) => s.id));
            nonConflicting.sort((a, b) =>
              Number(newIds.has(b.id)) - Number(newIds.has(a.id)) || a.date.localeCompare(b.date) || a.time.localeCompare(b.time),
            );

            let booked = false;
            let lastError = "no slot could be held";
            let attemptedSlot = nonConflicting[0];
            for (const slot of nonConflicting.slice(0, 3)) {
              attemptedSlot = slot;
              const details = await getSlotDetails(autoBook.authToken, slot.configToken, slot.date, partySize);
              if ("error" in details) {
                lastError = details.error;
                continue;
              }
              if (clientGone) break;
              const claim = await autoBook.lock.acquire(slot.date);
              if (!claim.ok) {
                lastError = claim.state === "uncertain"
                  ? `an earlier booking request for ${slot.date} never got a clear answer — check Resy; auto-book will not book that date again today`
                  : `another booking for ${slot.date} on this Resy account is in progress or was just made`;
                continue;
              }
              const result = await bookReservation(autoBook.authToken, details.bookToken, autoBook.paymentMethodId);
              await autoBook.lock.settle(slot.date, result.success ? "booked" : result.uncertain ? "uncertain" : "rejected");
              invalidateReservationCache(autoBook.authToken);
              if (result.success) {
                booked = true;
                console.log(`[AutoBook] BOOKED ${serialized.restaurant.name} ${slot.date} ${slot.time}`);
                await write({
                  type: "booking", restaurant: serialized.restaurant.name, restaurantId: serialized.restaurant.id,
                  date: slot.date, time: slot.time, success: true, reservationId: result.reservationId,
                });
                break;
              }
              lastError = result.error ?? "booking failed";
              if (result.uncertain) {
                lastError = `No clear answer from Resy (${lastError}). The table MAY be booked — check Resy. Auto-book paused for this restaurant.`;
                // Never try another slot while the outcome of this one is unknown.
                await write({ type: "autobook_done", restaurantId: serialized.restaurant.id, restaurant: serialized.restaurant.name, date: slot.date, time: slot.time, uncertain: true });
                // ...and nothing else is auto-booked in this poll either.
                autoBookHalted = true;
                break;
              }
            }
            if (!booked) {
              console.log(`[AutoBook] failed ${serialized.restaurant.name}: ${lastError}`);
              await write({
                type: "booking", restaurant: serialized.restaurant.name, restaurantId: serialized.restaurant.id,
                date: attemptedSlot.date, time: attemptedSlot.time, success: false, error: lastError,
              });
            }
          }
        }

        if (batchStart + BATCH_SIZE < monitored.length) {
          const r = (Math.random() + Math.random() + Math.random()) / 3;
          await delay(800 + r * 1200);
        }
      }

      // Restaurants we never got to this poll: report honestly as not checked.
      const seen = new Set(diffs.map((d) => d.restaurant.id));
      for (const restaurant of monitored) {
        if (seen.has(restaurant.id)) continue;
        const snapshot = monitorState.snapshots.get(restaurant.id);
        const known = snapshot ? Array.from(snapshot.slots.values()) : [];
        const skipped: SerializableSlotDiff = {
          restaurant,
          currentSlots: known,
          newSlots: [],
          droppedSlots: [],
          totalAvailable: known.length,
          checkedAt: snapshot?.checkedAt ?? new Date().toISOString(),
          status: "failed",
          failure: paused || consecutiveRefusedBatches >= 2 ? "blocked" : "error",
        };
        diffs.push(skipped);
        await write({ type: "result", diff: skipped });
      }

      const isBaseline = monitorState.pollCount === 0;
      monitorState.pollCount++;
      monitorState.lastPollAt = new Date().toISOString();

      const checkedOk = diffs.filter((d) => d.status !== "failed").length;
      const failedCount = diffs.length - checkedOk;
      const totalNew = diffs.reduce((sum, d) => sum + d.newSlots.length, 0);
      const elapsed = ((Date.now() - pollStart) / 1000).toFixed(1);
      const diag = getPollDiagnostics();
      markPollSuccess(checkedOk > 0);
      const allRefused = !clientGone && !paused && diffs.length > 0 && diffs.every((d) => d.failure === "blocked" || d.failure === "rate_limited");
      if (consecutiveRefusedBatches >= 2 || allRefused) {
        const until = recordRefused();
        console.warn(`[Poll #${pollNum}] Resy is refusing this server — no monitoring requests until ${new Date(until).toISOString()}`);
      } else if (checkedOk > 0) {
        recordAccepted();
      }
      console.log(`[Poll #${monitorState.pollCount}] Done ${elapsed}s | ok=${checkedOk} failed=${failedCount} | ${totalNew} new | ${diag}`);

      // Push notifications for genuinely new slots that match the user's filters.
      let notifyResult: { sent: string[]; failed: string[] } | undefined;
      if (notificationConfig.ntfy || notificationConfig.webhook) {
        const channel = `${notificationConfig.ntfy?.topic ?? ""}|${notificationConfig.webhook?.url ?? ""}`;
        const now = Date.now();
        for (const [k, at] of pushSent) if (now - at > PUSH_DEDUPE_MS) pushSent.delete(k);
        const alerts = diffs
          .map((d) => ({
            restaurant: d.restaurant,
            newSlots: d.newSlots.filter((s) => {
              if (timeFilters && !slotMatchesFilters(s, timeFilters)) return false;
              const key = `${channel}|${s.id}`;
              if (pushSent.has(key)) return false;
              pushSent.set(key, now);
              return true;
            }),
          }))
          .filter((a) => a.newSlots.length > 0);
        if (alerts.length > 0) notifyResult = await sendNotifications(notificationConfig, alerts);
      }

      const result: MonitorPollResult = {
        diffs,
        pollCount: monitorState.pollCount,
        lastPollAt: monitorState.lastPollAt,
        isBaseline,
        summary: formatPollSummary(diffs, isBaseline),
        checkedOk,
        checkFailed: failedCount,
        pausedUntil: monitoringPausedUntil(),
        rateLimitStats: getRateLimitStats(),
        diagnostics: diag,
        notificationsSent: notifyResult?.sent,
        notificationsFailed: notifyResult?.failed,
      };

      await write({ type: "done", pollResult: result });
      await writer.close().catch(() => {});
    };

    oneAtATime(processAsync)
      .catch(async (err) => {
        console.error("[Poll] Stream error:", err instanceof Error ? err.message : err);
        await write({ type: "error", error: "Monitor error" });
        await writer.close().catch(() => {});
      })
      .finally(releaseAutoBookLock);

    return new Response(stream.readable, {
      headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" },
    });
  } catch (err) {
    releaseAutoBookLock();
    console.error("[Poll] Error:", err instanceof Error ? err.message : err);
    return new Response(JSON.stringify({ type: "error", error: "Monitor error" }) + "\n", {
      status: 500,
      headers: { "Content-Type": "application/x-ndjson" },
    });
  }
}
