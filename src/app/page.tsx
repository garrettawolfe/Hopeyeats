"use client";

import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import { restaurants } from "@/data/restaurants";
import type { AvailabilitySlot } from "@/lib/resyApi";
import type { MonitorPollResult, SerializableSlotDiff } from "@/lib/resyMonitor";
import type { NotificationConfig } from "@/lib/notifications";
import type { ExternalSlot, ExternalStatus } from "@/lib/externalMonitor";
import { platformLinks } from "@/lib/externalMonitor";
import { useCompanion, type CompanionResult } from "@/lib/useCompanion";
import {
  DEFAULT_BRUNCH_TIME_WINDOWS,
  loadSettings,
  saveSettings,
  setActiveProfile,
  addProfile,
  getProfiles,
  type AppSettings,
} from "@/lib/settings";
import { slotMatchesFilters, type TimeFilters } from "@/lib/slotFilters";
import { apiFetch, getClientId, showBrowserNotification } from "@/lib/clientApi";
import { useResyAuth } from "@/lib/useResyAuth";
import AuthGate, { useSession } from "@/components/AuthGate";
import AppShell from "@/components/AppShell";
import SettingsDrawer from "@/components/SettingsDrawer";
import RestaurantMonitorCard, { type CardCheckState } from "@/components/RestaurantMonitorCard";
import DebugPanel from "@/components/DebugPanel";
import { useBackgroundAlerts } from "@/lib/useBackgroundAlerts";
import { ToastProvider, useToast } from "@/components/Toast";
import type { LogEntry, LogLevel } from "@/lib/logger";
import { makeTs } from "@/lib/logger";

/** Everything shown on the Live tab. */
const liveRestaurants = restaurants.filter(
  (r) =>
    (r.resyUrl !== null && (r.reservationMethod === "resy" || r.reservationMethod === "both")) ||
    r.reservationMethod === "opentable" ||
    r.reservationMethod === "sevenrooms" ||
    r.reservationMethod === "doordash",
);
const byId = new Map(liveRestaurants.map((r) => [r.id, r]));
const isResy = (id: string) => {
  const m = byId.get(id)?.reservationMethod;
  return m === "resy" || m === "both";
};

/** Monitor-only restaurants are checked in rotating groups of this size. */
const ROTATION_GROUP_SIZE = 10;
/** OpenTable / SevenRooms are checked every Nth cycle (~5 minutes). */
const EXTERNAL_EVERY_N_CYCLES = 5;
const BASE_INTERVAL_MS = 90_000;

interface BookingLog {
  id: string;
  restaurantName: string;
  date: string;
  time: string;
  partySize: number;
  status: "success" | "failed";
  error?: string;
  timestamp: string;
}

function timeAgo(iso: string): string {
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.floor(minutes / 60)}h ago`;
}

function filtersFrom(settings: AppSettings, brunch: boolean): TimeFilters {
  return {
    preferredDays: brunch ? ["saturday", "sunday"] : settings.preferredDays,
    dayTimeWindows: brunch ? DEFAULT_BRUNCH_TIME_WINDOWS : settings.dayTimeWindows,
    blackoutDates: settings.blackoutDates,
  };
}

/** Read an NDJSON response body, calling onEvent for each parsed line. */
async function readNdjson(res: Response, onEvent: (event: Record<string, unknown>) => void): Promise<void> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(line);
      } catch {
        continue; // malformed line
      }
      onEvent(event);
    }
  }
}

export default function Home() {
  return (
    <AuthGate>
      <ToastProvider>
        <HomeInner />
      </ToastProvider>
    </AuthGate>
  );
}

function HomeInner() {
  const { addToast } = useToast();
  const { user } = useSession();

  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [monitoredIds, setMonitoredIds] = useState<Set<string>>(() => new Set(liveRestaurants.map((r) => r.id)));
  const [autoBookIds, setAutoBookIds] = useState<Set<string>>(new Set());

  const [allSlots, setAllSlots] = useState<Map<string, AvailabilitySlot[]>>(new Map());
  const companion = useCompanion();
  const [externalSlots, setExternalSlots] = useState<Record<string, ExternalSlot[]>>({});
  const [checkStates, setCheckStates] = useState<Record<string, CardCheckState>>({});
  const [newSlotIds, setNewSlotIds] = useState<Set<string>>(new Set());
  const [pollCount, setPollCount] = useState(0);
  const [isPolling, setIsPolling] = useState(false);
  const [lastPollTime, setLastPollTime] = useState<string | null>(null);
  const [lastPollStats, setLastPollStats] = useState<{ ok: number; failed: number } | null>(null);
  const [, setTick] = useState(0);
  const [scanProgress, setScanProgress] = useState<{ restaurant: string; index: number; total: number } | null>(null);
  const [bookingInProgress, setBookingInProgress] = useState<string | null>(null);
  const [bookingLog, setBookingLog] = useState<BookingLog[]>([]);
  const [search, setSearch] = useState("");
  const [filterMode, setFilterMode] = useState<"all" | "available" | "monitored">("all");
  const [cityFilter, setCityFilter] = useState<"all" | "nyc" | "miami" | "hamptons">("all");
  const [mealFilter, setMealFilter] = useState<"all" | "dinner" | "bar" | "brunch">("all");
  const [debugLog, setDebugLog] = useState<LogEntry[]>([]);
  const [showDebugLog, setShowDebugLog] = useState(false);
  const [pausedUntil, setPausedUntil] = useState<number | null>(null);
  const [consecutiveFails, setConsecutiveFails] = useState(0);

  const addLog = useCallback((level: LogLevel, module: string, msg: string, data?: Record<string, unknown>) => {
    const ts = makeTs();
    setDebugLog((prev) => [{ ts, level, module, msg, ...(data ? { data } : {}) }, ...prev].slice(0, 200));
  }, []);

  // Global error capture
  useEffect(() => {
    const onError = (e: ErrorEvent) => addLog("error", "ui", e.message, { file: e.filename, line: e.lineno });
    const onReject = (e: PromiseRejectionEvent) => addLog("error", "ui", `Unhandled rejection: ${String(e.reason)}`);
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onReject);
    return () => {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onReject);
    };
  }, [addLog]);

  // ── Profile: one per signed-in name ────────────────────────────────────────
  useEffect(() => {
    if (!getProfiles().includes(user)) addProfile(user);
    setActiveProfile(user);
    const s = loadSettings(user);
    setSettings(s);
    const known = (ids: string[]) => ids.filter((id) => byId.has(id));
    if (s.monitoredIds.length > 0) setMonitoredIds(new Set(known(s.monitoredIds)));
    setAutoBookIds(new Set(known(s.autoBookIds).filter(isResy)));
  }, [user]);

  const reloadSettings = useCallback(() => setSettings(loadSettings(user)), [user]);
  const resy = useResyAuth(settings ? user : null, reloadSettings);

  // Latest values for the polling loop (it must never run on a stale closure).
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const monitoredRef = useRef(monitoredIds);
  monitoredRef.current = monitoredIds;
  const mealFilterRef = useRef(mealFilter);
  mealFilterRef.current = mealFilter;
  const resyRef = useRef(resy);
  resyRef.current = resy;

  const updateSettings = useCallback((patch: Partial<AppSettings>) => {
    setSettings((prev) => {
      if (!prev) return prev;
      const next = { ...prev, ...patch };
      saveSettings(next, user);
      return next;
    });
  }, [user]);

  const alerts = useBackgroundAlerts(settings, monitoredIds, updateSettings, useCallback((text: string) => addToast(text, "error", 15_000), [addToast]));
  // Either the server books or this page does, never both. Until we know which, this page does not.
  const serverBooks = alerts.bookingOn;
  const bookingIdsKey = alerts.bookingIds.join(",");
  const bolts = useMemo(() => (serverBooks ? new Set(bookingIdsKey ? bookingIdsKey.split(",") : []) : autoBookIds), [serverBooks, bookingIdsKey, autoBookIds]);
  const autoBookRef = useRef<Set<string>>(new Set());
  autoBookRef.current = alerts.status === null || serverBooks ? new Set() : autoBookIds;
  const refreshAlertsRef = useRef(alerts.refresh);
  refreshAlertsRef.current = alerts.refresh;

  const persistSelection = useCallback((monitored: Set<string>, autoBook: Set<string>) => {
    updateSettings({ monitoredIds: Array.from(monitored), autoBookIds: Array.from(autoBook) });
  }, [updateSettings]);

  // Once the server books, forget this page's own picks, so they cannot wake up again later.
  useEffect(() => {
    if (!serverBooks || autoBookIds.size === 0) return;
    setAutoBookIds(new Set());
    updateSettings({ autoBookIds: [] });
  }, [serverBooks, autoBookIds, updateSettings]);

  // Tick for "X ago" labels
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 10_000);
    return () => clearInterval(t);
  }, []);

  // ── Polling ────────────────────────────────────────────────────────────────
  const pollInFlight = useRef(false);
  const pollCycleRef = useRef(0);
  const consecutiveFailsRef = useRef(0);
  const externalSeenRef = useRef<Record<string, Set<string>>>({});

  const poll = useCallback(async () => {
    const currentSettings = settingsRef.current;
    const monitored = monitoredRef.current;
    if (!currentSettings || monitored.size === 0 || pollInFlight.current) return;
    pollInFlight.current = true;
    refreshAlertsRef.current(); // the server may have booked, or another device changed something
    setIsPolling(true);
    setScanProgress(null);

    const cycle = pollCycleRef.current++;
    const currentResy = resyRef.current;
    const brunch = mealFilterRef.current === "brunch";
    // What the user really wants booked / pushed: never affected by the brunch view.
    const realFilters = filtersFrom(currentSettings, false);
    // What is shown on screen right now.
    const timeFilters = filtersFrom(currentSettings, brunch);
    // Which days the server should look at: the real ones, plus the weekend while the brunch view is open.
    const pollFilters: TimeFilters =
      brunch && (realFilters.preferredDays?.length ?? 0) > 0
        ? { ...realFilters, preferredDays: Array.from(new Set([...(realFilters.preferredDays ?? []), "saturday", "sunday"])) }
        : realFilters;
    const partySize = currentSettings.partySize;

    // Auto-book restaurants every poll; the rest in rotating groups. Asking about all of them at once gets the server refused.
    const tier1 = Array.from(autoBookRef.current).filter((id) => monitored.has(id) && isResy(id));
    const others = Array.from(monitored).filter((id) => isResy(id) && !tier1.includes(id));
    let tier2 = others;
    if (others.length > ROTATION_GROUP_SIZE) {
      const groups = Math.ceil(others.length / ROTATION_GROUP_SIZE);
      const g = cycle % groups;
      tier2 = others.slice(g * ROTATION_GROUP_SIZE, (g + 1) * ROTATION_GROUP_SIZE);
    }
    const resyIds = [...tier1, ...tier2];
    addLog("info", "poll", `Poll #${cycle} start — ${resyIds.length} Resy restaurants`, { autoBook: tier1.length, rotating: tier2.length });

    const notifications: NotificationConfig = {};
    if (currentSettings.ntfyEnabled && currentSettings.ntfyTopic) notifications.ntfy = { enabled: true, topic: currentSettings.ntfyTopic };
    if (currentSettings.webhookEnabled && currentSettings.webhookUrl) {
      notifications.webhook = { enabled: true, type: currentSettings.webhookType, url: currentSettings.webhookUrl };
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 120_000);

    try {
      // ── Resy ──
      if (resyIds.length > 0) {
        const res = await apiFetch("/api/resy-monitor", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({
            clientId: getClientId(),
            restaurantIds: resyIds,
            partySize,
            notifications,
            authToken: currentResy.authToken,
            autoBookIds: tier1.length > 0 && currentResy.isConnected ? tier1 : undefined,
            timeFilters: pollFilters,
            autoBookFilters: realFilters,
          }),
        });

        if (!res.ok || !res.body) {
          const data = (await res.json().catch(() => ({}))) as { error?: string };
          addLog("error", "poll", `Monitor request failed (HTTP ${res.status})`, { error: data.error });
        } else {
          const streamNew = new Set<string>();
          await readNdjson(res, (event) => {
            if (event.type === "progress") {
              setScanProgress({ restaurant: String(event.restaurant), index: Number(event.index), total: Number(event.total) });
            } else if (event.type === "result") {
              const diff = event.diff as SerializableSlotDiff;
              setCheckStates((prev) => ({
                ...prev,
                [diff.restaurant.id]: { status: diff.status, failure: diff.failure, checkedAt: diff.checkedAt, windowEnd: diff.windowEnd ?? null, moreAvailableDates: diff.moreAvailableDates },
              }));
              // A failed check carries the last known slots; never overwrite real data with "nothing".
              if (diff.status !== "failed") {
                setAllSlots((prev) => new Map(prev).set(diff.restaurant.id, diff.currentSlots ?? []));
              }
              for (const slot of diff.newSlots ?? []) {
                if (slotMatchesFilters(slot, timeFilters)) streamNew.add(slot.id);
              }
            } else if (event.type === "booking") {
              const ok = Boolean(event.success);
              setBookingLog((prev) => [{
                id: `auto-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                restaurantName: String(event.restaurant),
                date: String(event.date),
                time: String(event.time),
                partySize,
                status: ok ? ("success" as const) : ("failed" as const),
                error: event.error ? String(event.error) : undefined,
                timestamp: new Date().toISOString(),
              }, ...prev].slice(0, 50));
              addLog(ok ? "success" : "error", "book", `Auto-book ${ok ? "booked" : "failed"} — ${event.restaurant} ${event.date} ${event.time}`, ok ? undefined : { error: event.error });
              addToast(
                ok ? `Auto-booked ${event.restaurant} — ${event.date} at ${event.time}` : `Auto-book failed: ${event.restaurant} — ${event.error ?? "unknown error"}`,
                ok ? "success" : "error",
                ok ? 10_000 : 6000,
              );
              if (ok) {
                showBrowserNotification("Reservation booked", `${event.restaurant} — ${event.date} at ${event.time}`, "wolfepack-booked");
                turnOffAutoBook(String(event.restaurantId));
              }
            } else if (event.type === "autobook_done") {
              // The account already holds a table there (or an outcome is unclear): stop auto-booking it.
              turnOffAutoBook(String(event.restaurantId));
              addLog("info", "book", `Auto-book turned off for ${event.restaurant} — ${event.uncertain ? "booking outcome unclear, check Resy" : `you already have a reservation on ${event.date}`}`);
              if (event.uncertain) addToast(`Check Resy: a booking for ${event.restaurant} may or may not have gone through.`, "error", 15_000);
            } else if (event.type === "autobook_unavailable") {
              addLog("warn", "book", `Auto-book unavailable this poll — ${event.reason}`);
            } else if (event.type === "done") {
              const result = event.pollResult as MonitorPollResult;
              setLastPollTime(new Date().toISOString());
              setPollCount((c) => c + 1);
              setPausedUntil(result.pausedUntil ?? null);
              setLastPollStats({ ok: result.checkedOk ?? 0, failed: result.checkFailed ?? 0 });
              setNewSlotIds(result.isBaseline ? new Set() : streamNew);

              const allFailed = (result.checkedOk ?? 0) === 0 && (result.checkFailed ?? 0) > 0;
              consecutiveFailsRef.current = allFailed ? consecutiveFailsRef.current + 1 : 0;
              setConsecutiveFails(consecutiveFailsRef.current);

              addLog(allFailed ? "warn" : "info", "poll", `Poll #${cycle} done — ${result.checkedOk ?? 0} checked, ${result.checkFailed ?? 0} could not be checked, ${streamNew.size} new matching`, { baseline: result.isBaseline });
              if (result.diagnostics) addLog("debug", "poll", `Diagnostics: ${result.diagnostics}`);
              if (result.notificationsFailed?.length) addLog("warn", "poll", `Push failed: ${result.notificationsFailed.join(", ")}`);

              if (!result.isBaseline && streamNew.size > 0 && currentSettings.browserNotificationsEnabled) {
                showBrowserNotification("New Resy tables", `${streamNew.size} new slot${streamNew.size !== 1 ? "s" : ""} matching your preferences`, "wolfepack-eats");
              }
            } else if (event.type === "error") {
              addLog("error", "poll", `Monitor error: ${String(event.error)}`);
            }
          });
        }
      }

      // ── OpenTable / SevenRooms (less often; they are read-only and rate-sensitive) ──
      if (cycle % EXTERNAL_EVERY_N_CYCLES === 0) {
        const idsFor = (method: string) => Array.from(monitored).filter((id) => byId.get(id)?.reservationMethod === method);
        const fetchExternal = async (endpoint: string, ids: string[]) => {
          if (ids.length === 0) return;
          try {
            const res = await apiFetch(endpoint, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              signal: controller.signal,
              body: JSON.stringify({ restaurantIds: ids, partySize, daysAhead: 15, timeFilters: pollFilters }),
            });
            if (!res.ok || !res.body) {
              addLog("error", "poll", `${endpoint} failed (HTTP ${res.status})`);
              return;
            }
            let fresh = 0;
            await readNdjson(res, (event) => {
              if (event.type !== "result" || typeof event.restaurantId !== "string") return;
              const id = event.restaurantId;
              const status = event.status as ExternalStatus;
              const slots = (event.slots as ExternalSlot[] | undefined) ?? [];
              setCheckStates((prev) => ({
                ...prev,
                [id]: { status, message: event.message ? String(event.message) : undefined, checkedAt: String(event.checkedAt ?? new Date().toISOString()) },
              }));
              if (status === "ok" || status === "partial") {
                const matching = slots.filter((s) => slotMatchesFilters(s, timeFilters));
                const keys = new Set(matching.map((s) => `${s.date}|${s.time}`));
                const before = externalSeenRef.current[id];
                if (before) for (const k of keys) if (!before.has(k)) fresh++;
                externalSeenRef.current[id] = keys;
                setExternalSlots((prev) => ({ ...prev, [id]: slots }));
              }
            });
            if (fresh > 0) {
              addLog("info", "poll", `${fresh} new table(s) on ${endpoint.includes("opentable") ? "OpenTable" : "SevenRooms"}`);
              if (currentSettings.browserNotificationsEnabled) {
                showBrowserNotification("New tables available", `${fresh} new slot${fresh !== 1 ? "s" : ""} on ${endpoint.includes("opentable") ? "OpenTable" : "SevenRooms"}`, "wolfepack-external");
              }
            }
          } catch (err) {
            if (!(err instanceof DOMException && err.name === "AbortError")) {
              addLog("error", "poll", `${endpoint} error`, { error: err instanceof Error ? err.message : String(err) });
            }
          }
        };
        await Promise.all([
          fetchExternal("/api/opentable-monitor", idsFor("opentable")),
          fetchExternal("/api/sevenrooms-monitor", idsFor("sevenrooms")),
        ]);
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        addLog("warn", "poll", "Poll timed out — will retry next cycle");
      } else {
        addLog("error", "poll", "Poll error", { error: err instanceof Error ? err.message : String(err) });
      }
    } finally {
      clearTimeout(timeout);
      setIsPolling(false);
      setScanProgress(null);
      pollInFlight.current = false;
    }
    // turnOffAutoBook is stable (defined below with refs only)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [addLog, addToast]);

  const turnOffAutoBook = useCallback((id: string) => {
    setAutoBookIds((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      persistSelection(monitoredRef.current, next);
      return next;
    });
  }, [persistSelection]);

  // The loop always calls the latest poll().
  const pollRef = useRef(poll);
  pollRef.current = poll;
  const settingsLoaded = settings !== null;
  useEffect(() => {
    if (!settingsLoaded) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    const loop = async () => {
      await pollRef.current();
      if (stopped) return;
      const fails = consecutiveFailsRef.current;
      // 90–117s normally; doubled per consecutive fully-failed poll, up to 8x.
      const interval = BASE_INTERVAL_MS * (1 + Math.random() * 0.3) * Math.min(2 ** fails, 8);
      timer = setTimeout(loop, interval);
    };
    loop();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [settingsLoaded]);

  // ── Handlers ───────────────────────────────────────────────────────────────

  const handleBook = async (slot: AvailabilitySlot, skipConflictCheck = false) => {
    if (!resy.authToken) {
      window.open(slot.resyUrl, "_blank", "noopener");
      return;
    }
    const partySize = settings?.partySize ?? 2;
    if (!skipConflictCheck) {
      const ok = window.confirm(`Book ${slot.venueName} on ${slot.date} at ${slot.time} for ${partySize}?\n\nThis books on your Resy account right now. Cancellation fees may apply.`);
      if (!ok) return;
    }
    setBookingInProgress(slot.id);
    try {
      const res = await apiFetch("/api/resy-book", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          configToken: slot.configToken,
          date: slot.date,
          partySize,
          restaurantName: slot.venueName,
          time: slot.time,
          authToken: resy.authToken,
          skipConflictCheck,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        success?: boolean; error?: string; conflict?: boolean;
      };

      if (res.status === 409 && data.conflict) {
        setBookingInProgress(null);
        const confirmed = window.confirm(
          `${data.error ?? "You may already have a reservation then."}\n\nBook ${slot.venueName} on ${slot.date} at ${slot.time} anyway?`,
        );
        if (confirmed) await handleBook(slot, true);
        return;
      }

      setBookingLog((prev) => [{
        id: `${slot.id}-${Date.now()}`, restaurantName: slot.venueName, date: slot.date, time: slot.time,
        partySize, status: data.success ? ("success" as const) : ("failed" as const),
        error: data.error, timestamp: new Date().toISOString(),
      }, ...prev].slice(0, 50));
      if (data.success) {
        addLog("success", "book", `Booked ${slot.venueName} ${slot.date} ${slot.time}`);
        addToast(`Booked ${slot.venueName} — ${slot.date} at ${slot.time}`, "success", 10_000);
      } else {
        addLog("error", "book", `Booking failed — ${slot.venueName}`, { error: data.error });
        addToast(`Booking failed: ${data.error ?? "Unknown error"}`, "error", 8000);
      }
    } catch {
      addToast(`Could not reach the server while booking ${slot.venueName}. Check Resy before retrying.`, "error", 10_000);
    } finally {
      setBookingInProgress(null);
    }
  };

  const changeServerBooking = async (ids: string[], on: boolean) => {
    const names = ids.map((id) => byId.get(id)?.name ?? id).join(", ");
    const problem = await alerts.changeBooking(ids, on);
    if (problem) addToast(on ? `Auto-book is not on for ${names}: ${problem}` : `Could NOT switch off auto-book for ${names}. The server may still book it. ${problem}`, "error", 20_000);
  };

  const toggleMonitor = (id: string) => {
    const nextMonitored = new Set(monitoredIds);
    const nextAuto = new Set(autoBookIds);
    if (nextMonitored.has(id)) {
      if (serverBooks && bolts.has(id)) void changeServerBooking([id], false);
      nextMonitored.delete(id);
      nextAuto.delete(id);
    } else {
      nextMonitored.add(id);
    }
    setMonitoredIds(nextMonitored);
    setAutoBookIds(nextAuto);
    persistSelection(nextMonitored, nextAuto);
  };

  const toggleAutoBook = (id: string) => {
    const next = new Set(autoBookIds);
    if (serverBooks && bolts.has(id)) {
      void changeServerBooking([id], false);
      return;
    }
    if (!serverBooks && next.has(id)) {
      next.delete(id);
    } else {
      const r = byId.get(id);
      // Say what will really be used: with server booking on, that is the server's copy.
      const days = (serverBooks ? alerts.status?.filters?.preferredDays : settings?.preferredDays) ?? [];
      const party = (serverBooks ? alerts.status?.partySize : settings?.partySize) ?? 2;
      if (days.length === 0) {
        addToast("Pick your preferred days and time windows in Settings before turning on auto-book.", "error", 8000);
        return;
      }
      const ok = window.confirm(
        `Turn on auto-book for ${r?.name ?? "this restaurant"}?\n\n` +
          `The first table for ${party} inside your time windows (${days.map((d) => d.slice(0, 3)).join(", ")}) will be booked on your Resy account automatically — including a table that is open right now. ` +
          `It books one reservation, then turns itself off. ${serverBooks ? "The server does this even when this page is closed." : "It only works while this page is open, unless you switch on \"Book for me with this page closed\" in Settings."}`,
      );
      if (!ok) return;
      if (serverBooks) {
        void changeServerBooking([id], true);
        return;
      }
      next.add(id);
    }
    setAutoBookIds(next);
    persistSelection(monitoredIds, next);
  };

  // ── Derived values ─────────────────────────────────────────────────────────

  const debugErrorCount = useMemo(() => debugLog.filter((e) => e.level === "error").length, [debugLog]);
  const monitoredNames = useMemo(() => liveRestaurants.filter((r) => monitoredIds.has(r.id)).map((r) => r.name), [monitoredIds]);
  const autoBookNames = useMemo(() => liveRestaurants.filter((r) => bolts.has(r.id)).map((r) => r.name), [bolts]);

  const activeFilters = useMemo(() => (settings ? filtersFrom(settings, mealFilter === "brunch") : null), [settings, mealFilter]);

  const filteredResySlots = useMemo(() => {
    const out = new Map<string, AvailabilitySlot[]>();
    for (const [id, slots] of allSlots) out.set(id, activeFilters ? slots.filter((s) => slotMatchesFilters(s, activeFilters)) : slots);
    return out;
  }, [allSlots, activeFilters]);

  const filteredExternalSlots = useMemo(() => {
    const out: Record<string, ExternalSlot[]> = {};
    for (const [id, slots] of Object.entries(externalSlots)) out[id] = activeFilters ? slots.filter((s) => slotMatchesFilters(s, activeFilters)) : slots;
    return out;
  }, [externalSlots, activeFilters]);

  const companionResults = useMemo(() => {
    const out: Record<string, CompanionResult> = {};
    for (const [id, r] of Object.entries(companion.status?.results ?? {})) out[id] = activeFilters ? { ...r, slots: r.slots.filter((s) => slotMatchesFilters(s, activeFilters)) } : r;
    return out;
  }, [companion.status, activeFilters]);

  const slotCount = useCallback(
    (id: string) => (isResy(id) ? filteredResySlots.get(id)?.length ?? 0 : (filteredExternalSlots[id]?.length ?? 0) + (companionResults[id]?.slots.length ?? 0)),
    [filteredResySlots, filteredExternalSlots, companionResults],
  );

  const sorted = useMemo(() => {
    const q = search.trim().toLowerCase();
    return liveRestaurants
      .filter((r) => {
        if (filterMode === "available" && slotCount(r.id) === 0) return false;
        if (filterMode === "monitored" && !monitoredIds.has(r.id)) return false;
        if (cityFilter !== "all" && r.city !== cityFilter) return false;
        if (mealFilter !== "all" && !r.category?.includes(mealFilter)) return false;
        if (!q) return true;
        return r.name.toLowerCase().includes(q) || r.neighborhood.toLowerCase().includes(q) || r.cuisine.toLowerCase().includes(q);
      })
      .sort((a, b) => {
        const diff = Number(slotCount(b.id) > 0) - Number(slotCount(a.id) > 0);
        return diff !== 0 ? diff : a.name.localeCompare(b.name);
      });
  }, [search, filterMode, cityFilter, mealFilter, monitoredIds, slotCount]);

  const totalSlots = useMemo(() => liveRestaurants.reduce((sum, r) => sum + slotCount(r.id), 0), [slotCount]);
  const availableCities = useMemo(() => new Set(liveRestaurants.map((r) => r.city)), []);

  if (!settings) return null;

  const partySize = settings.partySize;
  const partyChoices = Array.from(new Set([2, 3, 4, partySize])).sort((a, b) => a - b);
  const statusText = isPolling
    ? scanProgress ? `Scanning ${scanProgress.restaurant.split(",")[0]}…` : "Scanning…"
    : lastPollTime ? `Checked ${timeAgo(lastPollTime)}` : "Starting…";

  return (
    <AppShell
      subtitle={`Monitoring ${monitoredIds.size} restaurants`}
      actions={
        <>
          <div className="flex items-center gap-1.5 text-xs text-stone-300" aria-live="polite">
            <span
              aria-hidden="true"
              className={`w-2 h-2 rounded-full shrink-0 ${isPolling ? "bg-amber-400 animate-pulse" : consecutiveFails > 0 ? "bg-red-400" : totalSlots > 0 ? "bg-emerald-500" : "bg-stone-500"}`}
            />
            <span className="hidden md:inline">{statusText}</span>
            <span className="sr-only md:hidden">{statusText}</span>
          </div>
          <button
            type="button"
            onClick={() => setShowSettings(true)}
            aria-label="Settings"
            className="flex items-center gap-1.5 text-sm text-stone-200 hover:text-white transition-colors border border-stone-600 hover:border-stone-400 px-3 h-10 rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-white"
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
            </svg>
            <span className="hidden sm:inline">Settings</span>
          </button>
        </>
      }
      belowNav={
        isPolling && scanProgress ? (
          <div className="border-t border-stone-700">
            <div className="max-w-7xl mx-auto px-3 sm:px-6 lg:px-8 py-2">
              <div className="flex items-center justify-between text-xs mb-1">
                <span className="text-stone-200 truncate">Scanning {scanProgress.restaurant.split(",")[0]}</span>
                <span className="text-stone-300 shrink-0 ml-2">
                  {Math.min(scanProgress.index + 1, scanProgress.total)}/{scanProgress.total}
                </span>
              </div>
              <div
                className="h-1 bg-stone-700 rounded-full overflow-hidden"
                role="progressbar"
                aria-label="Scan progress"
                aria-valuemin={0}
                aria-valuemax={scanProgress.total}
                aria-valuenow={Math.min(scanProgress.index + 1, scanProgress.total)}
              >
                <div
                  className="h-full bg-gold rounded-full transition-all duration-500"
                  style={{ width: `${(Math.min(scanProgress.index + 1, scanProgress.total) / Math.max(scanProgress.total, 1)) * 100}%` }}
                />
              </div>
            </div>
          </div>
        ) : null
      }
    >
      <main className="max-w-7xl mx-auto px-3 sm:px-6 lg:px-8 py-4 sm:py-6">
        <h1 className="sr-only">Live availability</h1>

        {/* Status bar */}
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            <span className="text-stone-700">
              <strong className="text-charcoal">{monitoredIds.size}</strong> monitored
            </span>
            {totalSlots > 0 && <span className="text-emerald-700 font-medium">{totalSlots} open slot{totalSlots !== 1 ? "s" : ""}</span>}
            {newSlotIds.size > 0 && (
              <span className="text-emerald-800 font-bold bg-emerald-100 px-2 py-0.5 rounded-full text-xs">{newSlotIds.size} NEW</span>
            )}
            {bolts.size > 0 && (
              <span className="text-xs text-emerald-800 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full">Auto-book on: {bolts.size}</span>
            )}
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => { const all = new Set(liveRestaurants.map((r) => r.id)); setMonitoredIds(all); persistSelection(all, autoBookIds); }}
              className="text-xs text-stone-600 hover:text-charcoal underline px-2 py-2"
            >
              Monitor all
            </button>
            <button
              type="button"
              onClick={() => { if (serverBooks && bolts.size > 0) void changeServerBooking([...bolts], false); setMonitoredIds(new Set()); setAutoBookIds(new Set()); persistSelection(new Set(), new Set()); }}
              className="text-xs text-stone-600 hover:text-charcoal underline px-2 py-2"
            >
              Clear
            </button>
            <button
              type="button"
              onClick={() => poll()}
              disabled={isPolling}
              className="px-4 py-2 bg-charcoal text-white rounded-lg text-sm font-medium hover:bg-charcoal/80 transition-colors disabled:opacity-50"
            >
              {isPolling ? "Scanning…" : "Scan now"}
            </button>
          </div>
        </div>

        {/* Honest health line */}
        {consecutiveFails >= 1 && (
          <div role="alert" className="mb-4 bg-amber-50 border border-amber-300 rounded-xl px-4 py-3 text-sm text-amber-900">
            <strong>Resy could not be checked</strong> on the last {consecutiveFails} poll{consecutiveFails !== 1 ? "s" : ""} — its bot protection is refusing this server, or Resy is down.
            Cards below show the last known tables, not current availability. {pausedUntil ? `The server is giving Resy a rest until about ${new Date(pausedUntil).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}, then tries again on its own.` : <>Checks are slowed to about every {Math.round((BASE_INTERVAL_MS / 60_000) * Math.min(2 ** consecutiveFails, 8))} min and resume on their own.</>}
          </div>
        )}
        {consecutiveFails === 0 && lastPollStats && lastPollStats.failed > 0 && (
          <p className="mb-4 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
            {lastPollStats.failed} of {lastPollStats.ok + lastPollStats.failed} restaurants could not be checked on the last poll (marked on their cards).
          </p>
        )}

        {/* Recent bookings */}
        {bookingLog.length > 0 && (
          <section aria-label="Recent booking attempts" className="mb-4 bg-white border border-stone-200 rounded-2xl p-3 sm:p-4">
            <h2 className="text-sm font-semibold text-charcoal mb-2">Recent booking attempts</h2>
            <ul className="space-y-1.5 max-h-36 overflow-y-auto">
              {bookingLog.map((log) => (
                <li
                  key={log.id}
                  className={`flex items-start justify-between gap-2 px-3 py-1.5 rounded-lg text-xs ${log.status === "success" ? "bg-emerald-50 text-emerald-800" : "bg-red-50 text-red-700"}`}
                >
                  <span className="min-w-0 break-words">
                    {log.status === "success" ? "Booked" : "Failed"}: {log.restaurantName} {log.date} {log.time}
                    {log.status === "failed" && log.error ? ` — ${log.error}` : ""}
                  </span>
                  <span className="text-stone-500 shrink-0">{timeAgo(log.timestamp)}</span>
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* Resy connection banner */}
        {!resy.isConnected && resy.state.status !== "checking" && (
          <div className="mb-4 bg-gold/10 border border-gold/40 rounded-2xl px-4 py-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
            <div>
              <p className="font-medium text-charcoal text-sm">
                {resy.state.status === "invalid" ? "Your Resy login has expired" : "Connect your Resy account"}
              </p>
              <p className="text-xs text-stone-600 mt-0.5">Needed to book and to schedule snipes. Watching for tables works without it.</p>
            </div>
            <button
              type="button"
              onClick={() => setShowSettings(true)}
              className="shrink-0 px-4 py-2.5 bg-charcoal text-white rounded-xl text-sm font-medium hover:bg-charcoal/90 transition-colors"
            >
              Open Settings
            </button>
          </div>
        )}

        {/* Filters */}
        {availableCities.size > 1 && (
          <div className="flex flex-wrap gap-1 mb-3" role="group" aria-label="City">
            {([["all", "All cities"], ["nyc", "NYC"], ["miami", "Miami"], ["hamptons", "Hamptons"]] as const)
              .filter(([key]) => key === "all" || availableCities.has(key))
              .map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={cityFilter === key}
                  onClick={() => setCityFilter(key)}
                  className={`px-4 py-2 rounded-xl text-sm font-medium transition-colors ${cityFilter === key ? "bg-charcoal text-white" : "bg-white border border-stone-300 text-stone-700 hover:bg-stone-50"}`}
                >
                  {label}
                </button>
              ))}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2 mb-3">
          <div className="flex gap-1" role="group" aria-label="Meal">
            {([["all", "All"], ["dinner", "Dinner"], ["bar", "Bar"], ["brunch", "Brunch"]] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                aria-pressed={mealFilter === key}
                onClick={() => setMealFilter(key)}
                className={`px-3 py-2 rounded-lg text-sm font-medium transition-colors ${mealFilter === key ? "bg-charcoal text-white" : "bg-white border border-stone-300 text-stone-700 hover:bg-stone-50"}`}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="ml-auto flex items-center gap-1.5" role="group" aria-label="Party size">
            <span className="text-xs text-stone-600" aria-hidden="true">Party</span>
            {partyChoices.map((size) => (
              <button
                key={size}
                type="button"
                aria-pressed={partySize === size}
                aria-label={`Party of ${size}`}
                onClick={() => {
                  if (size === partySize) return;
                  updateSettings({ partySize: size });
                  // Slots are per party size: drop what we know and look again.
                  setAllSlots(new Map());
                  setExternalSlots({});
                  setNewSlotIds(new Set());
                  externalSeenRef.current = {};
                  pollCycleRef.current = 0;
                }}
                className={`w-10 h-10 rounded-lg text-sm font-medium transition-colors ${partySize === size ? "bg-charcoal text-white" : "bg-white border border-stone-300 text-stone-700 hover:bg-stone-50"}`}
              >
                {size}
              </button>
            ))}
          </div>
        </div>
        {mealFilter === "brunch" && (
          <p className="text-xs text-stone-600 mb-3">Brunch view: showing Sat/Sun 12:00–3:30 PM instead of your dinner windows.</p>
        )}

        <div className="flex flex-col sm:flex-row gap-2 mb-4 sm:mb-6">
          <label htmlFor="restaurant-search" className="sr-only">Search restaurants</label>
          <input
            id="restaurant-search"
            type="search"
            placeholder="Search restaurants…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="flex-1 min-w-0 px-4 py-2.5 border border-stone-300 rounded-xl text-base sm:text-sm focus:outline-none focus:ring-2 focus:ring-gold/60 bg-white"
          />
          <div className="flex gap-1" role="group" aria-label="Show">
            {(["all", "available", "monitored"] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                aria-pressed={filterMode === mode}
                onClick={() => setFilterMode(mode)}
                className={`flex-1 sm:flex-none px-3 sm:px-4 py-2.5 rounded-xl text-sm font-medium transition-colors ${filterMode === mode ? "bg-charcoal text-white" : "bg-white border border-stone-300 text-stone-700 hover:bg-stone-50"}`}
              >
                {mode === "all" ? "All" : mode === "available" ? `Open (${totalSlots})` : "Monitored"}
              </button>
            ))}
          </div>
        </div>

        {/* Restaurant grid */}
        {sorted.length === 0 ? (
          <div className="text-center py-16 text-stone-600">
            <p className="text-base mb-2">No restaurants match</p>
            <button
              type="button"
              onClick={() => { setFilterMode("all"); setSearch(""); setMealFilter("all"); setCityFilter("all"); }}
              className="text-sm underline hover:text-charcoal"
            >
              Clear filters
            </button>
          </div>
        ) : (
          <ul className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 sm:gap-4 list-none p-0">
            {sorted.map((r) => (
              <li key={r.id}>
                <RestaurantMonitorCard
                  restaurant={r}
                  slots={filteredResySlots.get(r.id) ?? []}
                  externalSlots={filteredExternalSlots[r.id] ?? []}
                  newSlotIds={newSlotIds}
                  isMonitored={monitoredIds.has(r.id)}
                  autoBookEnabled={bolts.has(r.id)}
                  isAuthenticated={resy.isConnected}
                  onToggleMonitor={toggleMonitor}
                  onToggleAutoBook={toggleAutoBook}
                  onBook={handleBook}
                  bookingInProgress={bookingInProgress}
                  check={checkStates[r.id] ?? null}
                  partySize={partySize}
                  companion={companionResults[r.id]}
                  platformLinks={isResy(r.id) ? [] : platformLinks(r, partySize)}
                />
              </li>
            ))}
          </ul>
        )}

        {/* Debug log */}
        <div className="mt-8">
          <button
            type="button"
            onClick={() => setShowDebugLog(!showDebugLog)}
            aria-expanded={showDebugLog}
            className="text-xs text-stone-600 hover:text-charcoal transition-colors flex items-center gap-1 mb-2 py-2"
          >
            <span aria-hidden="true">{showDebugLog ? "▼" : "▶"}</span> Activity log ({debugLog.length})
            {debugErrorCount > 0 && (
              <span className="ml-1 px-1.5 py-0.5 bg-red-100 text-red-700 rounded text-[11px] font-medium">{debugErrorCount} errors</span>
            )}
          </button>
          {showDebugLog && (
            <DebugPanel
              entries={debugLog}
              onClear={() => setDebugLog([])}
              resyConnected={resy.isConnected}
              resyName={resy.state.status === "connected" ? [resy.state.account.firstName, resy.state.account.lastName].filter(Boolean).join(" ") : ""}
              profile={user}
              partySize={partySize}
              monitoredCount={monitoredIds.size}
              monitoredNames={monitoredNames}
              autoBookNames={autoBookNames}
              pollCount={pollCount}
              lastPollTime={lastPollTime}
              isPolling={isPolling}
              preferredDays={settings.preferredDays}
              consecutiveFails={consecutiveFails}
            />
          )}
        </div>

        <footer className="mt-8 pt-6 border-t border-stone-200 text-center text-xs text-stone-600 pb-4 space-y-1">
          <p>Checks run only while this page is open. Resy is watched and can be booked here; OpenTable, SevenRooms and DoorDash open on their own sites.</p>
        </footer>
      </main>

      <SettingsDrawer
        open={showSettings}
        onClose={() => setShowSettings(false)}
        settings={settings}
        onSettingsChange={updateSettings}
        resy={resy}
        profile={user}
        alerts={alerts}
        autoBookIds={Array.from(bolts)}
        companion={companion}
      />
    </AppShell>
  );
}
