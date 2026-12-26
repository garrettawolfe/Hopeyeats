/**
 * Watches for new tables with no browser open, and pushes them to a phone via
 * ntfy. It books only for people who switched that on, and only at the
 * restaurants they picked (see bookingList.ts).
 *
 * Each round checks the few restaurants that have waited longest, so a full
 * pass takes minutes, not seconds: asking faster gets the server refused.
 */

import { restaurants } from "@/data/restaurants";
import { openSecret } from "@/lib/auth";
import { tryAutoBook } from "@/lib/autoBook";
import { getBookingList, removeBookings, stopBooking, type BookingList } from "@/lib/bookingList";
import { accountKeyFor, bookingLock } from "@/lib/bookingLock";
import { sevenRoomsBookingUrl } from "@/lib/externalMonitor";
import { loadDropRecords, noteWindow, saveDropRecords, type DropRecord } from "@/lib/dropLog";
import { formatDate, formatTime12, sendNtfyMessage } from "@/lib/notifications";
import { addDays, nyDateString } from "@/lib/nyTime";
import { isRedisConfigured } from "@/lib/redis";
import { flushOutbox, sendImportant } from "@/lib/outbox";
import { claimPush, releasePush } from "@/lib/pushDedupe";
import { isQuietHours, markPollSuccess, warmUpImperva, type AvailabilitySlot } from "@/lib/resyApi";
import { validateResyToken } from "@/lib/resyBooking";
import { checkRestaurant, MAX_WINDOW_DAYS } from "@/lib/resyCheck";
import { monitoringPausedUntil, oneAtATime, recordAccepted, recordRefused } from "@/lib/resyPace";
import { checkSevenRoomsVenue } from "@/lib/sevenRoomsCheck";
import { slotEligibleForAutoBook, slotMatchesFilters } from "@/lib/slotFilters";
import { datePriority, emptyMemory, observe, type Observation, type WatchMemory } from "@/lib/watchDiff";
import { canAutoBook, claimRound, getWatch, listWatches, loadMemory, saveMemory, signatureOf, type WatchConfig } from "@/lib/watchStore";

export const ROUND_MS = 90_000;
const RESY_PER_ROUND = 5;
/** Restaurants the server may book are looked at every round, up to this many; the rest take turns. */
const AUTO_BOOK_PER_ROUND = 3;
/** After this many booking attempts in a row that Resy turned down, stop and tell the user why. */
const MAX_FAILED_ATTEMPTS = 3;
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

/** Shared by the jobs of one round. */
interface Round {
  /** owners for whom nothing more is booked this round (an unclear answer, or a dead login) */
  halted: Set<string>;
  logins: Map<string, Promise<Login | null>>;
  /** booking windows seen this round, by restaurant */
  windows: Map<string, { end: string; at: number }>;
}

interface Login {
  authToken: string;
  paymentMethodId: number;
  accountId: string;
}

interface Job {
  config: WatchConfig;
  restaurant: Restaurant;
  memory: WatchMemory;
  /** the server may book this restaurant for this user */
  autoBook: boolean;
  round: Round;
}

type Checked = { ok: true; seen: Observation; bookable?: AvailabilitySlot[]; /** last date open for booking, when that is known */ windowEnd?: string } | { ok: false; problem: string; refused: boolean };

async function checkResy({ config, restaurant, memory }: Job): Promise<Checked> {
  const target = { id: restaurant.id, name: restaurant.name, resyVenueId: restaurant.resyVenueId!, resyUrl: restaurant.resyUrl!, advanceDays: restaurant.advanceDays };
  const c = await checkRestaurant(target, config.partySize, undefined, config.filters, DATES_PER_CHECK, datePriority(memory));
  if (c.status === "failed") return { ok: false, problem: c.failure ?? "error", refused: c.failure === "blocked" || c.failure === "rate_limited" };
  // Without the calendar we do not know which other dates have tables, so there is nothing safe to compare.
  if (c.windowEnd === undefined) return { ok: false, problem: "error", refused: false };
  return {
    ok: true,
    bookable: c.slots,
    ...(c.windowEnd ? { windowEnd: c.windowEnd } : {}),
    seen: { slots: c.slots, readDates: c.authoritativeDates, soldOutDates: c.authoritativeDates.filter((d) => !c.okDates.includes(d)), unopenedDates: [...c.moreAvailableDates, ...(c.unreadDates ?? [])], horizon: addDays(nyDateString(), MAX_WINDOW_DAYS) },
  };
}

async function checkSevenRooms({ config, restaurant }: Job): Promise<Checked> {
  const c = await checkSevenRoomsVenue(restaurant.sevenRoomsVenueId!, SEVENROOMS_DAYS, config.partySize);
  if (c.status !== "ok" && c.status !== "partial") return { ok: false, problem: c.status, refused: c.status === "blocked" };
  const today = nyDateString();
  const wanted = Array.from({ length: SEVENROOMS_DAYS }, (_, i) => addDays(today, i));
  const readDates = c.readDates ?? [];
  // The last date with a table. On the very last day we look at, it may only be our own limit.
  const last = c.status === "ok" ? c.slots.map((s) => s.date).sort().at(-1) : undefined;
  return { ok: true, ...(last && last < wanted[wanted.length - 1] ? { windowEnd: last } : {}), seen: { slots: c.slots, readDates, soldOutDates: [], unopenedDates: wanted.filter((d) => !readDates.includes(d)), horizon: wanted[wanted.length - 1] } };
}

function alertFor(restaurant: Restaurant, partySize: number, fresh: Array<{ date: string; time: string }>) {
  const lines = fresh.slice(0, MAX_LINES).map((s) => `${formatDate(s.date)}, ${formatTime12(s.time)}`);
  if (fresh.length > MAX_LINES) lines.push(`+${fresh.length - MAX_LINES} more`);
  const click = platformOf(restaurant) === "resy"
    ? `${restaurant.resyUrl}?date=${fresh[0].date}&seats=${partySize}`
    : sevenRoomsBookingUrl(restaurant.sevenRoomsVenueId!, fresh[0].date, partySize, fresh[0].time);
  return {
    title: `${restaurant.name}: ${fresh.length} new table${fresh.length === 1 ? "" : "s"} for ${partySize}`,
    body: lines.join("\n"),
    priority: "high" as const,
    tags: "fork_and_knife",
    click,
  };
}

const RESERVATIONS_URL = "https://resy.com/account/reservations-and-notify";
const tell = (config: WatchConfig, title: string, body: string, kind: "booked" | "problem" | "info" = "problem") =>
  sendImportant(config.owner, config.topic, {
    title, body, click: RESERVATIONS_URL,
    priority: kind === "info" ? "default" : "urgent",
    tags: kind === "booked" ? "tada" : kind === "problem" ? "warning" : "information_source",
  });

/** Take a restaurant off the list. If storage fails, the next round finds the reservation and tries again. */
const finished = (config: WatchConfig, restaurantId: string) =>
  removeBookings(config.owner, [restaurantId]).catch((err) => console.error("[Watch] could not update the booking list:", err instanceof Error ? err.message : err));

/** Open and check the stored Resy login once per round. null = cannot book for this person right now. */
function loginFor(config: WatchConfig, booking: BookingList, round: Round): Promise<Login | null> {
  let login = round.logins.get(config.owner);
  if (!login) {
    login = (async () => {
      const authToken = openSecret(booking.sealedAuthToken);
      const resy = authToken ? await validateResyToken(authToken) : { error: "stored login unreadable", invalid: true };
      const giveUp = async (title: string, body: string) => {
        await stopBooking(config.owner);
        await tell(config, title, body);
        return null;
      };
      if ("error" in resy) {
        // A passing error is retried next round; a dead login is not.
        return resy.invalid ? giveUp("Auto-book is off: reconnect Resy", "Resy no longer accepts the saved login. Reconnect Resy in the app, switch booking back on, and pick your restaurants again.") : null;
      }
      if (resy.paymentMethodId == null) return giveUp("Auto-book is off: no card on Resy", "Your Resy account has no payment method. Add one on resy.com, then switch booking back on and pick your restaurants again.");
      if (!resy.accountId) return giveUp("Auto-book is off", "Resy did not say which account the saved login belongs to, so booking is not safe. Reconnect Resy in the app.");
      return { authToken: authToken!, paymentMethodId: resy.paymentMethodId, accountId: resy.accountId };
    })().catch(() => null);
    round.logins.set(config.owner, login);
  }
  return login;
}

const failedAttempts = new Map<string, number>();

/** Test helper. */
export function _resetWatchState(): void {
  dropRecords = null;
  failedAttempts.clear();
}

/** Try to book one table that is open right now. Returns true if a table was booked. */
async function bookIfAllowed(job: Job, slots: AvailabilitySlot[], fresh: Array<{ date: string; time: string }>): Promise<boolean> {
  const { config, restaurant, round } = job;
  if (round.halted.has(config.owner) || !canAutoBook(config)) return false;
  const key = `${config.owner}|${restaurant.id}`;
  const candidates = slots.filter((s) => slotEligibleForAutoBook(s, config.filters));
  if (candidates.length === 0) {
    failedAttempts.delete(key);
    return false;
  }

  /** The person's booking list, if they still want exactly this booked; null otherwise or if that cannot be read. */
  const stillWanted = async (): Promise<BookingList | null> => {
    try {
      const [current, booking] = await Promise.all([getWatch(config.owner), getBookingList(config.owner)]);
      const wanted = current && signatureOf(current) === signatureOf(config) && current.restaurantIds.includes(restaurant.id);
      return wanted && booking?.restaurantIds.includes(restaurant.id) ? booking : null;
    } catch {
      return null;
    }
  };
  const booking = await stillWanted();
  if (!booking) return false;
  const login = await loginFor(config, booking, round);
  if (!login) {
    round.halted.add(config.owner);
    return false;
  }

  const freshKeys = new Set(fresh.map((s) => `${s.date}|${s.time}`));
  const outcome = await tryAutoBook({
    authToken: login.authToken,
    paymentMethodId: login.paymentMethodId,
    lock: bookingLock(accountKeyFor(login.accountId)),
    venueId: restaurant.resyVenueId!,
    candidates,
    newIds: new Set(candidates.filter((s) => freshKeys.has(`${s.date}|${s.time}`)).map((s) => s.id)),
    partySize: config.partySize,
    shouldStop: async () => (await stillWanted()) === null,
  });
  const when = (s: { date: string; time: string }) => `${formatDate(s.date)} at ${formatTime12(s.time)} for ${config.partySize}`;
  console.log(`[Watch] auto-book ${restaurant.name}: ${outcome.kind}${"error" in outcome ? ` (${outcome.error})` : ""}`);

  if (outcome.kind === "booked") {
    failedAttempts.delete(key);
    await tell(config, `Booked: ${restaurant.name}`, `${when(outcome.slot)}. It is on your Resy account now. Cancel there if you do not want it.`, "booked");
    await finished(config, restaurant.id);
    return true;
  }
  if (outcome.kind === "uncertain") {
    round.halted.add(config.owner);
    await tell(config, `Check Resy now: ${restaurant.name}`, `A booking request for ${when(outcome.slot)} got no clear answer and may have gone through. Auto-book is off for this restaurant.`);
    await finished(config, restaurant.id);
  } else if (outcome.kind === "already_holding") {
    await tell(config, `Auto-book done: ${restaurant.name}`, `You already have a table there on ${formatDate(outcome.date)}, so auto-book is off for this restaurant.`, "info");
    await finished(config, restaurant.id);
  } else if (outcome.kind === "failed" && outcome.refusedByResy) {
    const failures = (failedAttempts.get(key) ?? 0) + 1;
    failedAttempts.set(key, failures);
    if (failures >= MAX_FAILED_ATTEMPTS) {
      failedAttempts.delete(key);
      await tell(config, `Could not book ${restaurant.name}`, `Resy turned down ${failures} attempts in a row (last: ${outcome.error}). Auto-book is off for this restaurant. Book it on Resy if a table is still there.`);
      await finished(config, restaurant.id);
    }
  }
  return false;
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

  if (result.windowEnd) job.round.windows.set(restaurant.id, { end: result.windowEnd, at: now });
  const matching = { ...result.seen, slots: result.seen.slots.filter((s) => slotMatchesFilters(s, config.filters)) };
  const next = observe(memory, matching, nyDateString(), now);
  if (job.autoBook && result.bookable && (await bookIfAllowed(job, result.bookable, next.fresh))) {
    // The "Booked" message replaces the "new table" one.
    await saveMemory(config.owner, { [restaurant.id]: next.memory });
    return { memory: next.memory, refused: false, ok: true };
  }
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

let dropRecords: Record<string, DropRecord> | null = null;

/** Remember the booking windows seen this round, and log any date that has just opened. */
async function noteDrops(round: Round): Promise<void> {
  if (round.windows.size === 0) return;
  const records = (dropRecords ??= await loadDropRecords());
  const changed: Record<string, DropRecord> = {};
  for (const [id, { end, at }] of round.windows) {
    const before = records[id];
    changed[id] = records[id] = noteWindow(before, end, at);
    if (changed[id].drops.length > 0 && changed[id].drops.at(-1) !== before?.drops.at(-1)) {
      const d = changed[id].drops.at(-1)!;
      console.log(`[Drops] ${id} opened ${d.date} between ${new Date(d.after).toISOString()} and ${new Date(d.before).toISOString()}`);
    }
  }
  await saveDropRecords(changed);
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
  const round: Round = { halted: new Set(), logins: new Map(), windows: new Map() };
  const jobs: Job[] = [];
  for (const config of watches) {
    const [memories, booking] = await Promise.all([loadMemory(config.owner), getBookingList(config.owner), flushOutbox(config.owner, config.topic)]);
    const signature = signatureOf(config);
    const wanted = new Set(config.restaurantIds);
    for (const restaurant of restaurants) {
      if (!wanted.has(restaurant.id)) continue;
      const stored = memories[restaurant.id];
      const autoBook = platformOf(restaurant) === "resy" && Boolean(booking?.restaurantIds.includes(restaurant.id));
      jobs.push({ config, restaurant, autoBook, round, memory: stored?.signature === signature && now - (stored.okAt ?? 0) < STALE_MEMORY_MS ? stored : { ...emptyMemory(signature), attemptedAt: stored?.attemptedAt ?? 0 } });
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

  const resyAll = jobs.filter((j) => platformOf(j.restaurant) === "resy").sort(longestWaitFirst);
  const first = resyAll.filter((j) => j.autoBook).slice(0, AUTO_BOOK_PER_ROUND);
  const resyJobs = [...first, ...resyAll.filter((j) => !first.includes(j))].slice(0, RESY_PER_ROUND);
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
  await noteDrops(round).catch((err) => console.error("[Drops] not saved:", err instanceof Error ? err.message : err));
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
