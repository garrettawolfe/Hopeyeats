/**
 * Watches for new tables with no browser open, and pushes them to a phone via
 * ntfy. It never books anything.
 *
 * Each round checks the few restaurants that have waited longest, so a full
 * pass takes minutes, not seconds: asking faster gets the server refused.
 */

import { restaurants } from "@/data/restaurants";
import { sevenRoomsBookingUrl } from "@/lib/externalMonitor";
import { formatDate, formatTime12, sendNtfyMessage } from "@/lib/notifications";
import { addDays, nyDateString } from "@/lib/nyTime";
import { isRedisConfigured } from "@/lib/redis";
import { claimPush, releasePush } from "@/lib/pushDedupe";
import { isQuietHours, markPollSuccess, warmUpImperva } from "@/lib/resyApi";
import { checkRestaurant, MAX_WINDOW_DAYS } from "@/lib/resyCheck";
import { monitoringPausedUntil, oneAtATime, recordAccepted, recordRefused } from "@/lib/resyPace";
import { checkSevenRoomsVenue } from "@/lib/sevenRoomsCheck";
import { slotMatchesFilters } from "@/lib/slotFilters";
import { datePriority, emptyMemory, observe, type Observation, type WatchMemory } from "@/lib/watchDiff";
import { claimRound, getWatch, listWatches, loadMemory, saveMemory, signatureOf, type WatchConfig } from "@/lib/watchStore";

export const ROUND_MS = 90_000;
const RESY_PER_ROUND = 5;
const SEVENROOMS_PER_ROUND = 2;
const DATES_PER_CHECK = 3;
const SEVENROOMS_DAYS = 15;
const MAX_LINES = 6;
/** Do not keep the page's polls waiting longer than this. */
const RESY_BUDGET_MS = 45_000;
/** Memory older than this (alerts were off, or Resy was refusing) is too old to say what is new. */
const STALE_MEMORY_MS = 12 * 60 * 60 * 1000;

type Restaurant = (typeof restaurants)[number];
export type Platform = "resy" | "sevenrooms" | "unsupported";

export function platformOf(r: Restaurant): Platform {
  if ((r.reservationMethod === "resy" || r.reservationMethod === "both") && r.resyVenueId && r.resyUrl) return "resy";
  if (r.reservationMethod === "sevenrooms" && r.sevenRoomsVenueId) return "sevenrooms";
  return "unsupported";
}

interface Job {
  config: WatchConfig;
  restaurant: Restaurant;
  memory: WatchMemory;
}

type Checked = { ok: true; seen: Observation } | { ok: false; problem: string; refused: boolean };

async function checkResy({ config, restaurant, memory }: Job): Promise<Checked> {
  const target = { id: restaurant.id, name: restaurant.name, resyVenueId: restaurant.resyVenueId!, resyUrl: restaurant.resyUrl!, advanceDays: restaurant.advanceDays };
  const c = await checkRestaurant(target, config.partySize, undefined, config.filters, DATES_PER_CHECK, datePriority(memory));
  if (c.status === "failed") return { ok: false, problem: c.failure ?? "error", refused: c.failure === "blocked" || c.failure === "rate_limited" };
  // Without the calendar we do not know which other dates have tables, so there is nothing safe to compare.
  if (c.windowEnd === undefined) return { ok: false, problem: "error", refused: false };
  return {
    ok: true,
    seen: { slots: c.slots, readDates: c.authoritativeDates, soldOutDates: c.authoritativeDates.filter((d) => !c.okDates.includes(d)), unopenedDates: [...c.moreAvailableDates, ...(c.unreadDates ?? [])], horizon: addDays(nyDateString(), MAX_WINDOW_DAYS) },
  };
}

async function checkSevenRooms({ config, restaurant }: Job): Promise<Checked> {
  const c = await checkSevenRoomsVenue(restaurant.sevenRoomsVenueId!, SEVENROOMS_DAYS, config.partySize);
  if (c.status !== "ok" && c.status !== "partial") return { ok: false, problem: c.status, refused: c.status === "blocked" };
  const today = nyDateString();
  const wanted = Array.from({ length: SEVENROOMS_DAYS }, (_, i) => addDays(today, i));
  const readDates = c.readDates ?? [];
  return { ok: true, seen: { slots: c.slots, readDates, soldOutDates: [], unopenedDates: wanted.filter((d) => !readDates.includes(d)), horizon: wanted[wanted.length - 1] } };
}

function alertFor(restaurant: Restaurant, partySize: number, fresh: Array<{ date: string; time: string }>) {
  const lines = fresh.slice(0, MAX_LINES).map((s) => `${formatDate(s.date)}, ${formatTime12(s.time)}`);
  if (fresh.length > MAX_LINES) lines.push(`+${fresh.length - MAX_LINES} more`);
  const click = platformOf(restaurant) === "resy"
    ? `${restaurant.resyUrl}?date=${fresh[0].date}&seats=${partySize}`
    : sevenRoomsBookingUrl(restaurant.sevenRoomsVenueId!, fresh[0].date, partySize);
  return {
    title: `${restaurant.name}: ${fresh.length} new table${fresh.length === 1 ? "" : "s"} for ${partySize}`,
    body: lines.join("\n"),
    priority: "high" as const,
    tags: "fork_and_knife",
    click,
  };
}

/** Check one restaurant for one person, alert if something opened, and return what to remember. */
async function runJob(job: Job, check: (job: Job) => Promise<Checked>): Promise<{ memory: WatchMemory; refused: boolean; ok: boolean }> {
  const { config, restaurant, memory } = job;
  const now = Date.now();
  let result: Checked;
  try {
    result = await check(job);
  } catch (err) {
    console.error(`[Watch] ${restaurant.name} check crashed:`, err instanceof Error ? err.message : err);
    result = { ok: false, problem: "error", refused: false };
  }
  // A failed check teaches nothing about tables: keep what was known.
  if (!result.ok) return { memory: { ...memory, attemptedAt: now, problem: result.problem }, refused: result.refused, ok: false };

  const matching = { ...result.seen, slots: result.seen.slots.filter((s) => slotMatchesFilters(s, config.filters)) };
  const next = observe(memory, matching, nyDateString(), now);
  if (next.fresh.length > 0) {
    // Settings may have changed, or alerts been turned off, since this round began.
    const current = await getWatch(config.owner).catch(() => null);
    if (!current || current.topic !== config.topic || signatureOf(current) !== signatureOf(config) || !current.restaurantIds.includes(restaurant.id)) {
      return { memory, refused: false, ok: true };
    }
    const tables = next.fresh.map((s) => ({ venue: restaurant.id, partySize: config.partySize, ...s }));
    const unsent = tables.filter((t) => claimPush(config.topic, t));
    const sent = unsent.length === 0 || (await sendNtfyMessage({ topic: config.topic }, alertFor(restaurant, config.partySize, unsent)));
    if (!sent) unsent.forEach((t) => releasePush(config.topic, t));
    console.log(`[Watch] ${restaurant.name}: ${next.fresh.length} new, push ${sent ? "sent" : "FAILED"}`);
    // Not delivered: forget this look, so the same tables are news again next time.
    if (!sent) return { memory: { ...memory, attemptedAt: now, problem: "push_failed" }, refused: false, ok: true };
    // Saved at once, so a restart later in this round cannot repeat the alert.
    await saveMemory(config.owner, { [restaurant.id]: next.memory });
  }
  return { memory: next.memory, refused: false, ok: true };
}

const longestWaitFirst = (a: Job, b: Job) => a.memory.attemptedAt - b.memory.attemptedAt;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One round. Exported for tests; production calls it from startBackgroundWatch. */
export async function runWatchRound(gapMs = 1500): Promise<void> {
  if (!isRedisConfigured() || isQuietHours()) return;
  if (!(await claimRound(Math.floor(ROUND_MS / 1000) - 15))) return;
  const watches = await listWatches();
  if (watches.length === 0) return;

  const now = Date.now();
  const jobs: Job[] = [];
  for (const config of watches) {
    const memories = await loadMemory(config.owner);
    const signature = signatureOf(config);
    const wanted = new Set(config.restaurantIds);
    for (const restaurant of restaurants) {
      if (!wanted.has(restaurant.id)) continue;
      const stored = memories[restaurant.id];
      jobs.push({ config, restaurant, memory: stored?.signature === signature && now - (stored.okAt ?? 0) < STALE_MEMORY_MS ? stored : { ...emptyMemory(signature), attemptedAt: stored?.attemptedAt ?? 0 } });
    }
  }
  const pick = (platform: Platform, count: number) =>
    jobs.filter((j) => platformOf(j.restaurant) === platform).sort(longestWaitFirst).slice(0, count);

  const changed = new Map<string, Record<string, WatchMemory>>();
  const remember = (job: Job, memory: WatchMemory) => {
    const mine = changed.get(job.config.owner) ?? {};
    mine[job.restaurant.id] = memory;
    changed.set(job.config.owner, mine);
  };

  const resyJobs = pick("resy", RESY_PER_ROUND);
  const resyRound = async () => {
    if (resyJobs.length === 0 || monitoringPausedUntil() !== null) return;
    await warmUpImperva();
    const started = Date.now();
    let refusedInARow = 0;
    let accepted = false;
    for (const job of resyJobs) {
      const r = await runJob(job, checkResy);
      remember(job, r.memory);
      refusedInARow = r.refused ? refusedInARow + 1 : 0;
      accepted ||= r.ok;
      if (refusedInARow >= 2 || Date.now() - started > RESY_BUDGET_MS) break;
      await pause(gapMs);
    }
    // Keeps working cookies for the next round instead of fetching new ones every time.
    markPollSuccess(accepted);
    if (refusedInARow >= 2 || (refusedInARow > 0 && !accepted)) {
      const until = recordRefused();
      console.warn(`[Watch] Resy is refusing this server — no monitoring requests until ${new Date(until).toISOString()}`);
    } else if (accepted) {
      recordAccepted();
    }
  };
  const sevenRoomsRound = async () => {
    for (const job of pick("sevenrooms", SEVENROOMS_PER_ROUND)) {
      remember(job, (await runJob(job, checkSevenRooms)).memory);
      await pause(gapMs);
    }
  };

  await Promise.all([oneAtATime(resyRound), sevenRoomsRound()]);
  for (const [owner, memories] of changed) {
    // Turned off meanwhile: do not bring back what was just forgotten.
    if (await getWatch(owner)) await saveMemory(owner, memories);
  }
}

const running = globalThis as unknown as { __hopeyeatsWatch?: boolean };

/** Start the endless loop once per server process. */
export function startBackgroundWatch(): void {
  if (running.__hopeyeatsWatch) return;
  running.__hopeyeatsWatch = true;
  console.log("[Watch] background alerts loop started");
  const loop = async () => {
    try {
      await runWatchRound();
    } catch (err) {
      console.error("[Watch] round failed:", err instanceof Error ? err.message : err);
    }
    setTimeout(loop, ROUND_MS);
  };
  setTimeout(loop, 10_000);
}
