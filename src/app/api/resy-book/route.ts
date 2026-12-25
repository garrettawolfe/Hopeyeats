import { NextResponse } from "next/server";
import { createHash } from "node:crypto";
import { requireSession } from "@/lib/auth";
import {
  bookReservation,
  findMealConflict,
  getMealPeriod,
  getSlotDetails,
  invalidateReservationCache,
  lookupExistingReservations,
  prefetchPaymentMethod,
} from "@/lib/resyBooking";

/** Accounts with an interactive booking in flight, so a double click (or two tabs) cannot book twice. */
const inFlight = new Set<string>();

/**
 * POST /api/resy-book
 * Book one specific slot on the caller's own Resy account.
 *
 * Body: { authToken, configToken, date, time, partySize, restaurantName, skipConflictCheck? }
 *
 * The Resy token must come with the request; there is no server-side fallback
 * account. If the account already has a reservation in the same meal period
 * that day, answers 409 { conflict: true, ... } unless skipConflictCheck is set.
 */
export async function POST(request: Request) {
  const session = requireSession(request);
  if (!session.ok) return session.response;

  const t0 = Date.now();
  let lockKey: string | null = null;
  try {
    const body = (await request.json()) as {
      authToken?: string;
      configToken?: string;
      date?: string;
      time?: string;
      partySize?: number;
      restaurantName?: string;
      skipConflictCheck?: boolean;
    };
    const { authToken, configToken, date, time, restaurantName, skipConflictCheck } = body;
    const partySize = Number.isInteger(body.partySize) && body.partySize! > 0 ? body.partySize! : 2;

    if (!authToken) {
      return NextResponse.json({ error: "Not connected to Resy — connect your account in Settings" }, { status: 401 });
    }
    if (!configToken || !date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return NextResponse.json({ error: "configToken and date are required" }, { status: 400 });
    }
    console.log("[Book] START", { restaurant: restaurantName, date, time, partySize });

    // One interactive booking at a time per Resy account.
    lockKey = createHash("sha256").update(authToken).digest("hex");
    if (inFlight.has(lockKey)) {
      lockKey = null;
      return NextResponse.json({ error: "Another booking for this Resy account is already in progress" }, { status: 409 });
    }
    inFlight.add(lockKey);

    const paymentMethodId = await prefetchPaymentMethod(authToken);
    if (!paymentMethodId) {
      return NextResponse.json(
        { error: "Resy rejected your saved login, or the account has no payment method. Reconnect Resy in Settings." },
        { status: 401 },
      );
    }

    if (!skipConflictCheck && time) {
      const lookup = await lookupExistingReservations(authToken, { fresh: true });
      const conflicting = findMealConflict(lookup.reservations, date, time);
      if (conflicting) {
        return NextResponse.json(
          {
            conflict: true,
            existingVenue: conflicting.venue,
            existingTime: conflicting.time,
            existingDate: conflicting.date,
            error: `You already have a ${getMealPeriod(time)} reservation at ${conflicting.venue || "another restaurant"} on ${conflicting.date}`,
          },
          { status: 409 },
        );
      }
    }

    const details = await getSlotDetails(authToken, configToken, date, partySize);
    if ("error" in details) {
      return NextResponse.json(
        { success: false, error: `Could not hold this table: ${details.error}`, restaurantName, date, time, partySize },
        { status: 422 },
      );
    }

    const result = await bookReservation(authToken, details.bookToken, paymentMethodId);
    invalidateReservationCache(authToken);

    if (!result.success) {
      console.log("[Book] FAILED", { ms: Date.now() - t0, restaurant: restaurantName, date, time, error: result.error, uncertain: result.uncertain });
      return NextResponse.json(
        {
          ...result,
          error: result.uncertain
            ? `No clear answer from Resy (${result.error ?? "no response"}). The table MAY be booked — check your Resy reservations before trying again.`
            : result.error,
          restaurantName,
          date,
          time,
          partySize,
        },
        { status: result.uncertain ? 502 : 422 },
      );
    }

    console.log("[Book] SUCCESS", { ms: Date.now() - t0, restaurant: restaurantName, date, time });
    return NextResponse.json({ ...result, restaurantName, date, time, partySize });
  } catch (err) {
    console.error("[Book] ERROR", { ms: Date.now() - t0, error: err instanceof Error ? err.message : String(err) });
    return NextResponse.json({ error: "Booking error" }, { status: 500 });
  } finally {
    if (lockKey) inFlight.delete(lockKey);
  }
}
