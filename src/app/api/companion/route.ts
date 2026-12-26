import { NextResponse } from "next/server";
import { requireSession } from "@/lib/auth";
import {
  companionOwner, digestReport, fieldFor, isPaired, loadLayouts, loadSeen, loadState, nextDropWake, nextVisit, pageUrl, pairCompanion,
  parseReport, pauseFor, pruneSeen, saveLayout, saveSeen, saveState, unpairCompanion,
} from "@/lib/companion";
import { formatDate, formatTime12, sendNtfyMessage } from "@/lib/notifications";
import { nyDateString } from "@/lib/nyTime";
import { claimPush, releasePush } from "@/lib/pushDedupe";
import { isRedisConfigured } from "@/lib/redis";
import { getWatch, inTurn } from "@/lib/watchStore";

const NO_STORE = { "Cache-Control": "no-store" };
const reply = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: NO_STORE });
const MAX_LINES = 6;
const SEEN_EVERY_MS = 5 * 60_000;

/**
 * GET /api/companion
 *  - from the extension (Authorization: Bearer <pairing key>): { next: Visit | null, reason? }
 *  - from the app (session): is it paired and working, and what it has seen
 */
export async function GET(request: Request) {
  const owner = await companionOwner(request).catch(() => null);
  if (owner) {
    const [config, seen, state] = await Promise.all([getWatch(owner), loadSeen(owner), loadState(owner)]);
    const now = Date.now();
    if (now - (state.lastSeenAt ?? 0) > SEEN_EVERY_MS) await saveState(owner, { ...state, lastSeenAt: now });
    if (!config) return reply({ next: null, reason: "Turn on \"Alerts with this page closed\" in the app's Settings first." });
    const next = nextVisit(config, seen, state, now);
    return reply({ next, wakeAt: nextDropWake(config, now), ...(next ? {} : { reason: "Nothing to check right now." }) });
  }
  const session = requireSession(request);
  if (!session.ok) return session.response;
  if (!isRedisConfigured()) return reply({ available: false, paired: false });
  const [paired, state, seen, config] = await Promise.all([isPaired(session.userKey), loadState(session.userKey), loadSeen(session.userKey), getWatch(session.userKey)]);
  const today = nyDateString();
  const results: Record<string, { platform: string; checkedAt: number | null; problem?: string; slots: Array<{ date: string; time: string; seenAt: number }> }> = {};
  for (const [field, s] of Object.entries(seen)) {
    const [platform, id, date, party] = field.split("|");
    if (date < today || Number(party) !== config?.partySize) continue;
    const r = (results[id] ??= { platform, checkedAt: null, slots: [] });
    r.checkedAt = Math.max(r.checkedAt ?? 0, s.at ?? 0) || null;
    if (s.problem) r.problem = s.problem;
    for (const time of s.times) r.slots.push({ date, time, seenAt: s.at ?? s.tried });
  }
  for (const r of Object.values(results)) r.slots.sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time));
  const layouts = new URL(request.url).searchParams.has("layouts") ? { layouts: await loadLayouts(session.userKey) } : {};
  return reply({ available: true, paired, lastSeenAt: state.lastSeenAt ?? null, pausedUntil: state.pausedUntil ?? {}, results, ...layouts });
}

/** POST /api/companion — from the extension: what one page showed, or the layout of a page it could not read. */
export async function POST(request: Request) {
  const owner = await companionOwner(request).catch(() => null);
  if (!owner) {
    const session = requireSession(request);
    return session.ok ? reply({ error: "Only the Chrome companion can report." }, 403) : session.response;
  }
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (body?.layout) return (await saveLayout(owner, String(body.name), body.layout)) ? reply({ ok: true }) : reply({ error: "Layout not accepted" }, 400);
  const report = parseReport(body);
  if (!report) return reply({ error: "Not a report this app understands" }, 400);

  return inTurn(owner, async () => {
    const config = await getWatch(owner);
    if (!config) return reply({ ok: true, alerted: 0 });
    const now = Date.now();
    const wakeAt = nextDropWake(config, now);
    const all = await loadSeen(owner);
    const field = fieldFor(report.platform, report.restaurant.id, report.date, report.partySize);
    const { fresh, seen } = digestReport(report, all[field], config, now);
    if (report.status === "blocked") await saveState(owner, pauseFor(await loadState(owner), report.platform, now));

    const tables = fresh.map((time) => ({ venue: `${report.platform}:${report.restaurant.id}`, partySize: report.partySize, date: report.date, time }));
    const unsent = tables.filter((t) => claimPush(config.topic, t));
    if (unsent.length > 0) {
      const site = report.platform === "opentable" ? "OpenTable" : "DoorDash";
      const sent = await sendNtfyMessage({ topic: config.topic }, {
        title: `${report.restaurant.name}: ${unsent.length} new table${unsent.length === 1 ? "" : "s"} for ${report.partySize}`,
        body: `${formatDate(report.date)}: ${unsent.slice(0, MAX_LINES).map((t) => formatTime12(t.time)).join(", ")}${unsent.length > MAX_LINES ? ` +${unsent.length - MAX_LINES} more` : ""}. Tap to book on ${site}.`,
        priority: "urgent", tags: "fork_and_knife",
        click: pageUrl(report.restaurant, report.platform, report.date, unsent[0].time, report.partySize),
      });
      console.log(`[Companion] ${report.restaurant.name} ${report.date}: ${unsent.length} new, push ${sent ? "sent" : "FAILED"}`);
      if (!sent) {
        // Forget this look, so the same tables are news again next time.
        unsent.forEach((t) => releasePush(config.topic, t));
        if (all[field]) await saveSeen(owner, field, { ...all[field], tried: now });
        return reply({ ok: true, alerted: 0, wakeAt });
      }
    }
    await saveSeen(owner, field, seen);
    await pruneSeen(owner, all, nyDateString());
    return reply({
      ok: true, alerted: unsent.length, wakeAt,
      ...(unsent.length > 0 ? { url: pageUrl(report.restaurant, report.platform, report.date, unsent[0].time, report.partySize) } : {}),
    });
  });
}

/** PUT /api/companion — pair: returns the key to paste into the extension, once. */
export async function PUT(request: Request) {
  const session = requireSession(request);
  if (!session.ok) return session.response;
  if (!isRedisConfigured()) return reply({ error: "Pairing needs storage, which is not set up on this server." }, 503);
  return reply({ key: await pairCompanion(session.userKey) });
}

/** DELETE /api/companion — unpair and forget. */
export async function DELETE(request: Request) {
  const session = requireSession(request);
  if (!session.ok) return session.response;
  if (isRedisConfigured()) await unpairCompanion(session.userKey);
  return reply({ paired: false });
}
