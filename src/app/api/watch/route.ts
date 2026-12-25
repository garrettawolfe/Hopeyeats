import { NextResponse } from "next/server";
import { restaurants } from "@/data/restaurants";
import { requireSession } from "@/lib/auth";
import { platformOf } from "@/lib/backgroundWatch";
import { isValidNtfyTopic, sendNtfyMessage } from "@/lib/notifications";
import { isRedisConfigured } from "@/lib/redis";
import { isQuietHours } from "@/lib/resyApi";
import { monitoringPausedUntil } from "@/lib/resyPace";
import { getWatch, loadMemory, parseWatchConfig, patchWatch, removeWatch, saveWatch, signatureOf, type WatchConfig } from "@/lib/watchStore";

const NO_REDIS = "Background alerts need storage: UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN are not set.";

async function describe(config: WatchConfig | null) {
  if (!config) return { available: true, enabled: false };
  const memories = await loadMemory(config.owner);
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
    quiet: isQuietHours(),
    resy: { ...summary("resy"), pausedUntil: monitoringPausedUntil() },
    sevenrooms: summary("sevenrooms"),
    unsupported: chosen.filter((r) => platformOf(r) === "unsupported").map((r) => r.name),
  };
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

/** PUT /api/watch — turn on with exactly these settings. Body: { topic, restaurantIds, partySize, filters } */
export async function PUT(request: Request) {
  const session = requireSession(request);
  if (!session.ok) return session.response;
  const parsed = parseWatchConfig(session.userKey, await request.json().catch(() => null));
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  if (!isRedisConfigured()) return NextResponse.json({ error: NO_REDIS }, { status: 503 });
  try {
    await saveWatch(parsed.config);
    return NextResponse.json(await describe(parsed.config));
  } catch (err) {
    console.error("[Watch] save failed:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "Could not save background alerts." }, { status: 502 });
  }
}

/**
 * PATCH /api/watch — save only what changed on this device. Does nothing when alerts are off.
 * Body: { topic?, partySize?, filters?, addRestaurants?, removeRestaurants? }
 */
export async function PATCH(request: Request) {
  const session = requireSession(request);
  if (!session.ok) return session.response;
  if (!isRedisConfigured()) return NextResponse.json({ error: NO_REDIS }, { status: 503 });
  try {
    const result = await patchWatch(session.userKey, await request.json().catch(() => null));
    if (!result) return NextResponse.json({ available: true, enabled: false });
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: 400 });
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
  if (!isRedisConfigured()) return NextResponse.json({ error: NO_REDIS }, { status: 503 });
  try {
    await removeWatch(session.userKey);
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
