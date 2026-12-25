import { NextResponse } from "next/server";
import { restaurants } from "@/data/restaurants";
import { requireSession, sealSecret } from "@/lib/auth";
import { platformOf } from "@/lib/backgroundWatch";
import { addBookings, bookableIds, getBookingList, MAX_BOOKINGS, removeBookings, startBooking, stopBooking } from "@/lib/bookingList";
import { isValidNtfyTopic, sendNtfyMessage } from "@/lib/notifications";
import { isRedisConfigured } from "@/lib/redis";
import { isQuietHours } from "@/lib/resyApi";
import { validateResyToken } from "@/lib/resyBooking";
import { monitoringPausedUntil } from "@/lib/resyPace";
import { canAutoBook, getWatch, inTurn, loadMemory, parseWatchConfig, patchWatch, removeWatch, saveWatch, signatureOf, type WatchConfig } from "@/lib/watchStore";

const NO_REDIS = "Background alerts need storage: UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN are not set.";

async function describe(config: WatchConfig | null) {
  if (!config) return { available: true, enabled: false };
  const [memories, booking] = await Promise.all([loadMemory(config.owner), getBookingList(config.owner)]);
  const signature = signatureOf(config);
  const chosen = restaurants.filter((r) => config.restaurantIds.includes(r.id));
  const summary = (platform: "resy" | "sevenrooms") => {
    const mine = chosen.filter((r) => platformOf(r) === platform);
    const checks = mine.map((r) => memories[r.id]).filter((m) => m?.signature === signature);
    const okTimes = checks.map((m) => m.okAt ?? 0);
    return { watching: mine.length, checked: okTimes.filter(Boolean).length, lastOkAt: Math.max(0, ...okTimes) || null };
  };
  return {
    available: true,
    enabled: true,
    topic: config.topic,
    partySize: config.partySize,
    restaurantIds: [...config.restaurantIds].sort(),
    filters: config.filters,
    // Where the server may book, or null when that is off. The stored login is never sent back.
    booking: booking ? { restaurantIds: booking.restaurantIds } : null,
    quiet: isQuietHours(),
    resy: { ...summary("resy"), pausedUntil: monitoringPausedUntil() },
    sevenrooms: summary("sevenrooms"),
    unsupported: chosen.filter((r) => platformOf(r) === "unsupported").map((r) => r.name),
  };
}

const TOO_MANY = `The server can book at up to ${MAX_BOOKINGS} restaurants at a time. Switch one off first.`;

/** Check a Resy login for server-side booking. Returns a message for the user if it cannot be used. */
async function loginProblem(authToken: unknown): Promise<string | null> {
  if (typeof authToken !== "string" || !authToken) return "Connect your Resy account first.";
  const resy = await validateResyToken(authToken);
  if ("error" in resy) return resy.invalid ? "Resy says your saved login has expired. Reconnect Resy, then try again." : `Could not confirm your Resy login right now (${resy.error}). Nothing was changed.`;
  if (resy.paymentMethodId == null) return "Your Resy account has no payment method on file. Add one on resy.com first.";
  return resy.accountId ? null : "Resy did not say which account this login belongs to, so the server cannot book safely.";
}

/** GET /api/watch — are background alerts on for the signed-in user, and are they working? */
export async function GET(request: Request) {
  const session = requireSession(request);
  if (!session.ok) return session.response;
  if (!isRedisConfigured()) return NextResponse.json({ available: false, enabled: false, error: NO_REDIS });
  try {
    return NextResponse.json(await describe(await getWatch(session.userKey)));
  } catch (err) {
    console.error("[Watch] status failed:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "Could not load background alerts." }, { status: 502 });
  }
}

/**
 * PUT /api/watch — turn on with exactly these settings.
 * Body: { topic, restaurantIds, partySize, filters, booking? }
 * booking: { authToken, restaurantIds } also lets the server book there, inside these same
 * settings. Everything is checked before anything is saved.
 */
export async function PUT(request: Request) {
  const session = requireSession(request);
  if (!session.ok) return session.response;
  return inTurn(session.userKey, () => put(request, session.userKey));
}

async function put(request: Request, owner: string) {
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const booking = body?.booking as { authToken?: unknown; restaurantIds?: unknown } | undefined;
  const toBook = bookableIds(booking?.restaurantIds);
  const watched = Array.isArray(body?.restaurantIds) ? body.restaurantIds : null;
  // Whatever the server may book, it must also watch.
  const alreadyBooked = booking || !isRedisConfigured() ? [] : (await getBookingList(owner).catch(() => null))?.restaurantIds ?? [];
  const parsed = parseWatchConfig(owner, watched ? { ...body, restaurantIds: [...watched, ...toBook, ...alreadyBooked] } : body);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  if (!isRedisConfigured()) return NextResponse.json({ error: NO_REDIS }, { status: 503 });
  if (booking) {
    if (!canAutoBook(parsed.config)) return NextResponse.json({ error: "Pick your preferred days and hours first. The server only books inside them." }, { status: 400 });
    if (toBook.length > MAX_BOOKINGS) return NextResponse.json({ error: TOO_MANY }, { status: 400 });
    const problem = await loginProblem(booking.authToken);
    if (problem) return NextResponse.json({ error: problem }, { status: 400 });
  }
  try {
    await saveWatch(parsed.config);
    if (booking) await startBooking(owner, sealSecret(booking.authToken as string), toBook);
    return NextResponse.json(await describe(parsed.config));
  } catch (err) {
    console.error("[Watch] save failed:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "Could not save background alerts." }, { status: 502 });
  }
}

/**
 * PATCH /api/watch — save only what changed on this device. Does nothing when alerts are off.
 * Body: { topic?, partySize?, filters?, addRestaurants?, removeRestaurants?,
 *         stopBooking?: true, addBooking?: id[], removeBooking?: id[] }
 */
export async function PATCH(request: Request) {
  const session = requireSession(request);
  if (!session.ok) return session.response;
  return inTurn(session.userKey, () => patch(request, session.userKey));
}

async function patch(request: Request, owner: string) {
  const body = ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  if (!isRedisConfigured()) {
    // Without storage nothing can be booking, so there is nothing to stop.
    return body.stopBooking === true ? NextResponse.json({ available: false, enabled: false }) : NextResponse.json({ error: NO_REDIS }, { status: 503 });
  }
  try {
    // Switching booking off comes first and does not depend on anything else being valid.
    if (body.stopBooking === true) await stopBooking(owner);
    const unwatched = Array.isArray(body.removeRestaurants) ? body.removeRestaurants : [];
    await removeBookings(owner, bookableIds([...unwatched, ...bookableIds(body.removeBooking)]));

    const toAdd = bookableIds(body.addBooking);
    if (toAdd.length > 0) {
      const list = await getBookingList(owner);
      if (!list) return NextResponse.json({ error: "Server booking is off. Switch it on in Settings first." }, { status: 409 });
      if (new Set([...list.restaurantIds, ...toAdd]).size > MAX_BOOKINGS) return NextResponse.json({ error: TOO_MANY }, { status: 400 });
      const added = Array.isArray(body.addRestaurants) ? body.addRestaurants : [];
      body.addRestaurants = [...added, ...toAdd];
    }
    const result = await patchWatch(owner, body);
    if (!result) return NextResponse.json({ available: true, enabled: false });
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: 400 });
    await addBookings(owner, toAdd);
    return NextResponse.json(await describe(result.config));
  } catch (err) {
    console.error("[Watch] update failed:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "Could not save background alerts." }, { status: 502 });
  }
}

/** DELETE /api/watch — turn off and forget. */
export async function DELETE(request: Request) {
  const session = requireSession(request);
  if (!session.ok) return session.response;
  return inTurn(session.userKey, () => remove(session.userKey));
}

async function remove(owner: string) {
  if (!isRedisConfigured()) return NextResponse.json({ error: NO_REDIS }, { status: 503 });
  try {
    await stopBooking(owner);
    await removeWatch(owner);
    return NextResponse.json({ available: true, enabled: false });
  } catch (err) {
    console.error("[Watch] remove failed:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "Could not turn background alerts off." }, { status: 502 });
  }
}

/** POST /api/watch — send one test push. Body: { topic } */
export async function POST(request: Request) {
  const session = requireSession(request);
  if (!session.ok) return session.response;
  const topic = ((await request.json().catch(() => null)) as { topic?: unknown } | null)?.topic;
  if (!isValidNtfyTopic(topic)) return NextResponse.json({ error: "Enter an ntfy topic name first." }, { status: 400 });
  const sent = await sendNtfyMessage({ topic }, { title: "WolfePack Eats test", body: "Phone alerts are working. New tables will look like this.", tags: "white_check_mark" });
  return sent ? NextResponse.json({ sent: true }) : NextResponse.json({ error: "ntfy did not accept the message. Try again in a minute." }, { status: 502 });
}
