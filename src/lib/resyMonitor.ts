/**
 * Resy Reservation Monitor — detects net-new availability slots.
 *
 * - Slot diffing: compares current vs previous availability per restaurant
 * - Duplicate suppression: 10-minute cooldown per slot to avoid alert spam
 * - Failed checks never touch the snapshot (see updateSnapshot)
 *
 * State is one object per client; nothing here is shared between callers.
 */

import type { AvailabilitySlot } from "./resyApi";

export interface MonitoredRestaurant {
  id: string;
  name: string;
  resyVenueId: number;
  resyUrl: string;
  advanceDays: number;
}

export interface SlotDiff {
  restaurant: MonitoredRestaurant;
  newSlots: AvailabilitySlot[];
  droppedSlots: AvailabilitySlot[];
  totalAvailable: number;
  checkedAt: string; // ISO timestamp
}

export interface MonitorSnapshot {
  restaurantId: string;
  slotIds: Set<string>;
  slots: Map<string, AvailabilitySlot>;
  checkedAt: string;
  /** dates known to have tables whose slots were not loaded at this check */
  unopenedDates?: Set<string>;
}

// ─── Monitor State ───────────────────────────────────────────────────────────

const ALERT_COOLDOWN_MS = 10 * 60 * 1000; // 10 minutes

export interface MonitorState {
  snapshots: Map<string, MonitorSnapshot>;
  /** slotId → when it was last reported as new (suppresses flapping slots) */
  recentAlerts: Map<string, number>;
  lastPollAt: string | null;
  pollCount: number;
  lastUsedAt: number;
}

export function createMonitorState(): MonitorState {
  return {
    snapshots: new Map(),
    recentAlerts: new Map(),
    lastPollAt: null,
    pollCount: 0,
    lastUsedAt: Date.now(),
  };
}

function isRecentlyAlerted(state: MonitorState, slotId: string, now: number): boolean {
  const alertedAt = state.recentAlerts.get(slotId);
  if (alertedAt === undefined) return false;
  if (now - alertedAt > ALERT_COOLDOWN_MS) {
    state.recentAlerts.delete(slotId);
    return false;
  }
  return true;
}

function markAlerted(state: MonitorState, slotId: string, now: number): void {
  state.recentAlerts.set(slotId, now);
  if (state.recentAlerts.size > 5000) {
    for (const [id, ts] of state.recentAlerts) {
      if (now - ts > ALERT_COOLDOWN_MS) state.recentAlerts.delete(id);
    }
  }
}

// ─── Slot Diffing ────────────────────────────────────────────────────────────

export interface UpdateOptions {
  /**
   * true  — `currentSlots` is the complete picture: slots missing from it are gone.
   * false — the check was only partly successful: keep previously seen slots
   *         (we do not know they are gone) and only add what we did see.
   */
  complete: boolean;
  /**
   * With `complete: false`: dates we DO have the full, current answer for
   * (read successfully, or known to have no inventory). Previously seen slots
   * on these dates are replaced; slots on other dates are kept as last known.
   */
  authoritativeDates?: string[];
  /**
   * Dates that have tables but were not opened at this check. When one is
   * opened for the first time later, its tables are a baseline, not news.
   */
  unopenedDates?: string[];
  now?: number;
}

/**
 * Fold one successful (or partly successful) check into the state and report
 * what is new. MUST NOT be called for a check that failed outright: an empty
 * list from a blocked request is not "no availability", and recording it would
 * make every real slot look brand new on the next good poll.
 *
 * The first time a restaurant is seen its slots are the baseline: they are
 * returned as `currentSlots`, not as new.
 */
export function updateSnapshot(
  state: MonitorState,
  restaurant: MonitoredRestaurant,
  currentSlots: AvailabilitySlot[],
  options: UpdateOptions = { complete: true },
): SlotDiff & { isFirstCheck: boolean } {
  const now = options.now ?? Date.now();
  const checkedAt = new Date(now).toISOString();
  const previous = state.snapshots.get(restaurant.id);

  const merged = new Map<string, AvailabilitySlot>();
  if (previous && !options.complete) {
    const authoritative = new Set(options.authoritativeDates ?? []);
    for (const [id, slot] of previous.slots) {
      if (!authoritative.has(slot.date)) merged.set(id, slot);
    }
  }
  for (const slot of currentSlots) merged.set(slot.id, slot);

  let newSlots: AvailabilitySlot[] = [];
  const droppedSlots: AvailabilitySlot[] = [];

  if (!previous) {
    for (const slot of currentSlots) markAlerted(state, slot.id, now);
  } else {
    const firstLook = previous.unopenedDates ?? new Set<string>();
    newSlots = currentSlots.filter((s) => !previous.slotIds.has(s.id) && !firstLook.has(s.date) && !isRecentlyAlerted(state, s.id, now));
    for (const slot of currentSlots) {
      if (firstLook.has(slot.date) || newSlots.includes(slot)) markAlerted(state, slot.id, now);
    }
    // Whatever was known and is no longer in the merged picture is gone
    // (for a partial check that is only slots on dates we re-read).
    for (const [id, slot] of previous.slots) {
      if (!merged.has(id)) droppedSlots.push(slot);
    }
  }

  state.snapshots.set(restaurant.id, {
    restaurantId: restaurant.id,
    slotIds: new Set(merged.keys()),
    slots: merged,
    checkedAt,
    unopenedDates: new Set(options.unopenedDates ?? []),
  });

  return {
    restaurant,
    newSlots,
    droppedSlots,
    totalAvailable: merged.size,
    checkedAt,
    isFirstCheck: !previous,
  };
}

// ─── Serializable types for API transport ────────────────────────────────────

/**
 * How a restaurant's check went this poll.
 *   ok       — checked; `currentSlots` is the real answer (possibly empty)
 *   partial  — some dates could not be checked; `currentSlots` is incomplete
 *   failed   — could not be checked at all; see `failure`. Slots shown are the
 *              last known ones, NOT a statement that nothing is available.
 */
export type CheckStatus = "ok" | "partial" | "failed";
export type CheckFailureReason = "blocked" | "rate_limited" | "venue_not_found" | "error";

export interface SerializableSlotDiff {
  restaurant: MonitoredRestaurant;
  currentSlots: AvailabilitySlot[]; // ALL currently known slots
  newSlots: AvailabilitySlot[];
  droppedSlots: AvailabilitySlot[];
  totalAvailable: number;
  checkedAt: string;
  status: CheckStatus;
  failure?: CheckFailureReason;
  /** how many dates in the booking window were looked at this poll */
  datesChecked?: number;
  /** last date Resy currently lets anyone book, when known */
  windowEnd?: string | null;
  /** dates Resy reports as having tables that were not opened this poll (no slot detail) */
  moreAvailableDates?: string[];
}

export interface MonitorPollResult {
  /** monitoring is not asking Resy anything until this time (ms), because it refused us */
  pausedUntil?: number | null;
  diffs: SerializableSlotDiff[];
  pollCount: number;
  lastPollAt: string;
  isBaseline: boolean;
  summary: string;
  /** restaurants whose check succeeded (fully or partly) this poll */
  checkedOk: number;
  /** restaurants that could not be checked this poll */
  checkFailed: number;
  rateLimitStats?: {
    totalRequests: number;
    total429s: number;
    isBackedOff: boolean;
    backoffRemaining: number;
  };
  diagnostics?: string;
  notificationsSent?: string[];
  notificationsFailed?: string[];
}

/**
 * Format a human-readable summary of a poll result.
 */
export function formatPollSummary(
  diffs: Array<Pick<SlotDiff, "totalAvailable" | "newSlots" | "droppedSlots">>,
  isBaseline: boolean,
): string {
  if (isBaseline) {
    const totalSlots = diffs.reduce((sum, d) => sum + d.totalAvailable, 0);
    const restaurants = diffs.filter((d) => d.totalAvailable > 0).length;
    return `Baseline scan: ${totalSlots} slots across ${restaurants} restaurants.`;
  }

  const newTotal = diffs.reduce((sum, d) => sum + d.newSlots.length, 0);
  const droppedTotal = diffs.reduce(
    (sum, d) => sum + d.droppedSlots.length,
    0,
  );

  if (newTotal === 0 && droppedTotal === 0) {
    return "No changes detected.";
  }

  const parts: string[] = [];
  if (newTotal > 0)
    parts.push(`${newTotal} new slot${newTotal !== 1 ? "s" : ""} found`);
  if (droppedTotal > 0)
    parts.push(
      `${droppedTotal} slot${droppedTotal !== 1 ? "s" : ""} taken`,
    );
  return parts.join(", ") + ".";
}
