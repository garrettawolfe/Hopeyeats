import { NextResponse } from "next/server";
import { getPublicAppUrl } from "@/lib/appUrl";
import { accountKeyFor, bookingLock } from "@/lib/bookingLock";
import { openSecret } from "@/lib/auth";
import { sendNtfyMessage } from "@/lib/notifications";
import { verifyQStashSignature } from "@/lib/qstash";
import { findAvailabilityDetailed, parseSlots, resetConsecutiveErrors, warmUpImperva } from "@/lib/resyApi";
import {
  bookReservation,
  getSlotDetails,
  invalidateReservationCache,
  lookupExistingReservations,
  validateResyToken,
} from "@/lib/resyBooking";
import { runSnipe, type SnipeOutcome } from "@/lib/snipeRunner";
import { claimSnipeRun, getSnipe, updateSnipe, type StoredSnipe } from "@/lib/snipeStore";
import { recordTimerTest } from "@/lib/timerTest";
import { snipeTargetsFor } from "@/lib/snipeValidation";

export const maxDuration = 300;

/** If QStash calls this long after the drop, the tables are gone: do not book blind. */
const MAX_LATE_MS = 5 * 60 * 1000;

async function finishSnipe(snipe: StoredSnipe, status: "completed" | "failed", result: string): Promise<void> {
  await updateSnipe(snipe.id, { status, result, finishedAt: new Date().toISOString() }).catch((err) => {
    console.error("[Cron] could not record result:", err instanceof Error ? err.message : err);
  });
}

async function notifyOutcome(snipe: StoredSnipe, outcome: Pick<SnipeOutcome, "booked" | "uncertain" | "summary">): Promise<void> {
  if (!snipe.ntfy?.topic) return;
  let click: string | undefined;
  try {
    click = `${getPublicAppUrl()}/snipe`;
  } catch {
    click = undefined;
  }
  await sendNtfyMessage(snipe.ntfy, {
    title: outcome.booked ? "Booked" : outcome.uncertain ? "Snipe: check Resy now" : "Snipe finished - no booking",
    body: outcome.summary,
    priority: outcome.booked || outcome.uncertain ? "urgent" : "low",
    tags: outcome.booked ? "tada" : outcome.uncertain ? "warning" : "x",
    click: outcome.booked || outcome.uncertain ? "https://resy.com/account/reservations-and-notify" : click,
  });
}

/**
 * POST /api/cron/snipe-scheduler
 *
 * Called by QStash ~45 seconds before a drop. Body: { snipeId }.
 * Authentication is the QStash signature (this route has no session).
 *
 * At most one run per snipe ever starts: the run is claimed atomically in
 * Redis, so a duplicate delivery returns 200 without doing anything.
 */
export async function POST(request: Request) {
  const bodyText = await request.text();
  if (!(await verifyQStashSignature(request, bodyText))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let snipeId: unknown;
  let timerTestId: unknown;
  try {
    ({ snipeId, timerTestId } = JSON.parse(bodyText) ?? {});
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  if (typeof timerTestId === "string" && timerTestId) {
    return NextResponse.json({ timerTest: await recordTimerTest(timerTestId).catch(() => false) });
  }
  if (typeof snipeId !== "string" || !snipeId) {
    return NextResponse.json({ error: "snipeId required" }, { status: 400 });
  }

  // From here on always answer 2xx: a non-2xx could make the scheduler deliver again.
  let snipe: StoredSnipe | null;
  try {
    snipe = await getSnipe(snipeId);
    if (!snipe) return NextResponse.json({ skipped: "cancelled or unknown snipe" });
    if (snipe.status !== "waiting") return NextResponse.json({ skipped: `already ${snipe.status}` });
    if (!(await claimSnipeRun(snipeId))) return NextResponse.json({ skipped: "already claimed" });
  } catch (err) {
    console.error("[Cron] storage error before run:", err instanceof Error ? err.message : err);
    return NextResponse.json({ skipped: "storage error — not run" });
  }

  const dropAtMs = new Date(snipe.dropAt).getTime();
  const lateMs = Date.now() - dropAtMs;
  console.log(`[Cron] START snipe=${snipeId} restaurants=${snipe.restaurantIds.length} dates=${snipe.dates.length} window=${snipe.snipeWindowSeconds}s T${lateMs >= 0 ? "+" : ""}${Math.round(lateMs / 1000)}s`);

  // If the record vanished between the read and now, the snipe was cancelled.
  let stillThere = false;
  try {
    stillThere = await updateSnipe(snipeId, { status: "running", startedAt: new Date().toISOString() });
  } catch (err) {
    console.error("[Cron] storage error marking run:", err instanceof Error ? err.message : err);
  }
  if (!stillThere) return NextResponse.json({ skipped: "cancelled, or storage unavailable — not run" });

  const fail = async (result: string, notify = true) => {
    console.log(`[Cron] DONE snipe=${snipeId} — ${result}`);
    await finishSnipe(snipe!, "failed", result);
    if (notify) await notifyOutcome(snipe!, { booked: false, summary: result });
    return NextResponse.json({ booked: false, result });
  };

  try {
    if (lateMs > MAX_LATE_MS) {
      return await fail(`Not run — the scheduler fired ${Math.round(lateMs / 60000)} min after the drop.`);
    }

    const authToken = openSecret(snipe.sealedAuthToken);
    if (!authToken) {
      return await fail("Not run — the saved Resy login could not be decrypted (app password changed?). Schedule it again.");
    }

    const targets = snipeTargetsFor(snipe.restaurantIds).map((r) => ({
      id: r.id,
      name: r.name,
      resyVenueId: r.resyVenueId!,
      resyUrl: r.resyUrl!,
    }));
    if (targets.length === 0) return await fail("Not run — none of the restaurants has a known Resy venue id.");

    // Confirm the login and card. A transient refusal is retried until shortly
    // before the drop; only Resy's explicit "invalid" ends the run early.
    let paymentMethodId: number | null = null;
    let accountId: string | null = null;
    let authProblem = "Resy could not be reached to confirm the saved login";
    for (let attempt = 0; attempt < 6; attempt++) {
      const resy = await validateResyToken(authToken);
      if (!("error" in resy)) {
        if (resy.paymentMethodId == null) return await fail("Not run — the Resy account has no payment method on file.");
        paymentMethodId = resy.paymentMethodId;
        accountId = resy.accountId;
        break;
      }
      if (resy.invalid) return await fail("Not run — Resy says the saved login has expired. Reconnect Resy and schedule again.");
      authProblem = resy.error;
      if (Date.now() > dropAtMs - 5000) break;
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
    if (paymentMethodId === null) {
      return await fail(`Not run — could not confirm the Resy login before the drop (${authProblem}).`);
    }
    if (!accountId) return await fail("Not run — Resy did not say which account this login belongs to, so a double booking could not be ruled out.");
    const lock = bookingLock(accountKeyFor(accountId));

    await warmUpImperva().catch(() => {});
    resetConsecutiveErrors();

    const outcome = await runSnipe(
      {
        targets,
        dates: snipe.dates,
        preferredTimes: snipe.preferredTimes,
        timeRadius: snipe.timeRadius,
        partySize: snipe.partySize,
        authToken,
        paymentMethodId,
        // Begin a beat early: clocks differ and some venues release a second or two ahead.
        startAtMs: dropAtMs - 1500,
        deadlineMs: Math.max(dropAtMs, Date.now()) + snipe.snipeWindowSeconds * 1000,
      },
      {
        find: (venueId, date, partySize, token) => findAvailabilityDetailed(venueId, date, partySize, token, undefined, { minGapMs: 0, ignoreBackoff: true }),
        parse: (result, target, partySize) => parseSlots(result.data, target.resyVenueId, target.name, target.resyUrl, partySize),
        details: getSlotDetails,
        book: bookReservation,
        reservations: (token, fresh) => lookupExistingReservations(token, { fresh }),
        claimDate: async (date) => (await lock.acquire(date)).ok,
        settleDate: lock.settle,
        now: () => Date.now(),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        shouldAbort: async () => (await getSnipe(snipeId as string).catch(() => snipe)) === null,
        log: (msg) => console.log(`[Cron] snipe=${snipeId} ${msg}`),
      },
    );

    invalidateReservationCache(authToken);
    console.log(`[Cron] DONE snipe=${snipeId} booked=${outcome.booked} attempts=${outcome.attempts} ${JSON.stringify(outcome.counts)}`);
    await finishSnipe(snipe, outcome.booked ? "completed" : "failed", outcome.summary);
    await notifyOutcome(snipe, outcome);
    return NextResponse.json({ booked: outcome.booked, result: outcome.summary, attempts: outcome.attempts });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Unknown error";
    console.error(`[Cron] ERROR snipe=${snipeId}: ${msg}`);
    return await fail(`Run crashed (${msg}) — check Resy for a booking before retrying.`);
  }
}
