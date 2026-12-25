import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { requireSession, sealSecret } from "@/lib/auth";
import { AppUrlError, getPublicAppUrl } from "@/lib/appUrl";
import { nextDropInstant } from "@/lib/nyTime";
import { isValidNtfyTopic } from "@/lib/notifications";
import { getQStashClient } from "@/lib/qstash";
import { isRedisConfigured } from "@/lib/redis";
import { validateResyToken } from "@/lib/resyBooking";
import {
  cleanupSnipes,
  getSnipe,
  listSnipes,
  removeSnipe,
  saveSnipe,
  SNIPE_LEAD_SECONDS,
  toPublicSnipe,
  type StoredSnipe,
} from "@/lib/snipeStore";
import { snipeTargetsFor, validateSnipeRequest } from "@/lib/snipeValidation";

/**
 * GET /api/scheduled-snipes — the signed-in user's snipes (never credentials).
 */
export async function GET(request: Request) {
  const session = requireSession(request);
  if (!session.ok) return session.response;

  if (!isRedisConfigured()) {
    return NextResponse.json({
      snipes: [],
      schedulingAvailable: false,
      warning: "Scheduling is unavailable: UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN are not set.",
    });
  }
  let schedulingProblem: string | null = null;
  if (!getQStashClient()) schedulingProblem = "Scheduling is unavailable: QSTASH_TOKEN is not set.";
  else {
    try {
      getPublicAppUrl();
    } catch (err) {
      schedulingProblem = err instanceof Error ? err.message : "This server does not know its public URL.";
    }
  }

  try {
    await cleanupSnipes().catch(() => 0);
    const snipes = (await listSnipes(session.userKey)).map(toPublicSnipe);
    return NextResponse.json({
      snipes,
      schedulingAvailable: schedulingProblem === null,
      ...(schedulingProblem ? { warning: schedulingProblem } : {}),
    });
  } catch (err) {
    console.error("[Scheduler] GET failed:", err instanceof Error ? err.message : err);
    return NextResponse.json({
      snipes: [],
      schedulingAvailable: false,
      warning: "Could not reach Redis — check UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN.",
    });
  }
}

/**
 * POST /api/scheduled-snipes — schedule a snipe for the next drop.
 *
 * Body: { restaurantIds, dates, preferredTimes, timeRadius?, snipeWindowSeconds?,
 *         partySize?, dropTime: "HH:MM" (New York), authToken, ntfyTopic? }
 *
 * Refuses (and stores nothing) unless the callback can actually be delivered.
 */
export async function POST(request: Request) {
  const session = requireSession(request);
  if (!session.ok) return session.response;

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const validated = validateSnipeRequest(body);
  if (!validated.ok) return NextResponse.json({ error: validated.error }, { status: 400 });
  const req = validated.value;

  const authToken = typeof body?.authToken === "string" ? body.authToken : "";
  if (!authToken) return NextResponse.json({ error: "Connect your Resy account first" }, { status: 400 });

  if (!isRedisConfigured()) {
    return NextResponse.json({ error: "Scheduling is unavailable: UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN are not set." }, { status: 503 });
  }
  const qstash = getQStashClient();
  if (!qstash) {
    return NextResponse.json({ error: "Scheduling is unavailable: QSTASH_TOKEN is not set." }, { status: 503 });
  }
  let appUrl: string;
  try {
    appUrl = getPublicAppUrl();
  } catch (err) {
    const message = err instanceof AppUrlError ? err.message : "This server does not know its public URL.";
    console.error("[Scheduler]", message);
    return NextResponse.json({ error: message }, { status: 503 });
  }

  // Fail now, not at the drop, if the Resy session is dead or has no card.
  const resy = await validateResyToken(authToken);
  if ("error" in resy) {
    return NextResponse.json(
      {
        error: resy.invalid
          ? "Resy says your saved login has expired. Reconnect Resy in Settings, then schedule again."
          : `Could not confirm your Resy login right now (${resy.error}). Nothing was scheduled — try again in a minute.`,
      },
      { status: resy.invalid ? 400 : 502 },
    );
  }
  if (resy.paymentMethodId == null) {
    return NextResponse.json({ error: "Your Resy account has no payment method on file — add one on resy.com first." }, { status: 400 });
  }

  const ntfyTopic = body?.ntfyTopic;
  const dropAt = nextDropInstant(req.dropTime);
  const targets = snipeTargetsFor(req.restaurantIds);
  const id = `sn_${randomUUID()}`;

  const snipe: StoredSnipe = {
    id,
    owner: session.userKey,
    restaurantIds: req.restaurantIds,
    restaurantNames: req.restaurantIds.map((rid) => targets.find((t) => t.id === rid)?.name ?? rid),
    dates: req.dates,
    preferredTimes: req.preferredTimes,
    timeRadius: req.timeRadius,
    snipeWindowSeconds: req.snipeWindowSeconds,
    partySize: req.partySize,
    dropTime: req.dropTime,
    dropAt: dropAt.toISOString(),
    sealedAuthToken: sealSecret(authToken),
    status: "waiting",
    createdAt: new Date().toISOString(),
    ...(isValidNtfyTopic(ntfyTopic) ? { ntfy: { topic: ntfyTopic } } : {}),
  };

  try {
    await saveSnipe(snipe);
  } catch (err) {
    console.error("[Scheduler] save failed:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "Could not save the snipe (Redis error)." }, { status: 502 });
  }

  try {
    const notBefore = Math.max(
      Math.floor(dropAt.getTime() / 1000) - SNIPE_LEAD_SECONDS,
      Math.floor(Date.now() / 1000) + 1,
    );
    const result = await qstash.publishJSON({
      url: `${appUrl}/api/cron/snipe-scheduler`,
      // The payload is only an id: no credentials ever travel through QStash.
      body: { snipeId: id },
      notBefore,
      // A booking job must never be redelivered automatically.
      retries: 0,
      deduplicationId: id,
    });
    snipe.qstashMessageId = result.messageId;
    await saveSnipe(snipe);
  } catch (err) {
    await removeSnipe(id).catch(() => {});
    console.error("[Scheduler] QStash publish failed:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "Could not schedule with QStash — nothing was saved. Check QSTASH_TOKEN / QSTASH_URL." }, { status: 502 });
  }

  console.log(`[Scheduler] snipe ${id} scheduled for ${snipe.dropAt} (${req.dropTime} NY)`);
  return NextResponse.json({ snipe: toPublicSnipe(snipe) });
}

/**
 * DELETE /api/scheduled-snipes?id=xxx — cancel one of the user's snipes.
 */
export async function DELETE(request: Request) {
  const session = requireSession(request);
  if (!session.ok) return session.response;

  const id = new URL(request.url).searchParams.get("id");
  if (!id) return NextResponse.json({ error: "id required" }, { status: 400 });

  try {
    const snipe = await getSnipe(id);
    if (!snipe || snipe.owner !== session.userKey) {
      return NextResponse.json({ error: "Snipe not found" }, { status: 404 });
    }
    if (snipe.status === "running") {
      return NextResponse.json({ error: "This snipe is running right now and cannot be cancelled." }, { status: 409 });
    }
    // Remove the record first: the runner refuses to start without it, so the
    // snipe is cancelled even if the QStash delete below fails.
    await removeSnipe(id);
    if (snipe.qstashMessageId && snipe.status === "waiting") {
      try {
        await getQStashClient()?.messages.delete(snipe.qstashMessageId);
      } catch {
        /* already delivered or gone */
      }
    }
    return NextResponse.json({ removed: id });
  } catch (err) {
    console.error("[Scheduler] DELETE failed:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "Failed to remove snipe" }, { status: 500 });
  }
}
