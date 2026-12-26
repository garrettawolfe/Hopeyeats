"use client";

import { useState, useEffect, useCallback, useMemo } from "react";

import type { Restaurant } from "@/data/restaurants";
import { verification } from "@/data/verification";
import type { ObservedDropTime } from "@/lib/dropLog";
import type { LogLevel } from "@/lib/logger";
import TimerTest from "@/components/TimerTest";
import { apiFetch } from "@/lib/clientApi";
import { diningDateForNextDrop, parseBookingTimeTo24, weekdayName } from "@/lib/nyTime";

interface ScheduledSnipe {
  id: string;
  restaurantIds: string[];
  restaurantNames: string[];
  dates: string[];
  preferredTimes: string[];
  timeRadius: number;
  snipeWindowSeconds: number;
  partySize: number;
  dropTime: string; // "HH:MM" New York time
  dropAt: string; // ISO instant
  status: "waiting" | "running" | "completed" | "failed";
  result?: string;
  qstashScheduled?: boolean;
  notifies?: boolean;
}

type LiveWindow =
  | { ok: true; lastBookableDate: string; nextDateToOpen: string; availableDates: string[] }
  | { ok: false; reason: string };

interface Props {
  restaurants: Restaurant[];
  isAuthenticated: boolean;
  authToken?: string;
  partySize: number;
  dayTimeWindows?: Record<string, { start?: string; end?: string }>;
  /** ntfy topic to push the result to, if the user enabled ntfy */
  ntfyTopic?: string;
  onLog?: (level: LogLevel, msg: string, data?: Record<string, unknown>) => void;
}

const TIME_OPTIONS = [
  "10:00", "10:30", "11:00", "11:30", "12:00", "12:30",
  "13:00", "13:30", "14:00", "14:30", "15:00", "15:30",
  "17:00", "17:30", "18:00", "18:30", "19:00", "19:30",
  "20:00", "20:30", "21:00", "21:30", "22:00",
];

function timesFromWindows(
  dates: string[],
  windows: Record<string, { start?: string; end?: string }>,
): Set<string> {
  const result = new Set<string>();
  for (const date of dates) {
    const dayName = weekdayName(date);
    const win = windows[dayName];
    if (!win) continue;
    for (const t of TIME_OPTIONS) {
      if ((!win.start || t >= win.start) && (!win.end || t <= win.end)) result.add(t);
    }
  }
  return result;
}

/** Every half hour of the day. */
const DROP_TIME_OPTIONS = Array.from({ length: 48 }, (_, i) => `${String(Math.floor(i / 2)).padStart(2, "0")}:${i % 2 ? "30" : "00"}`);

function formatTime12(t: string): string {
  const [h, m] = t.split(":").map(Number);
  const ampm = h >= 12 ? "PM" : "AM";
  return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${ampm}`;
}

function formatDateShort(dateStr: string): string {
  const d = new Date(dateStr + "T12:00:00");
  return d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
}

/** The dining date that opens at the next drop (New York time), or null if the window is unknown. */
function getDropDate(restaurant: Restaurant, scheduleDropTime: string): string | null {
  if (!restaurant.advanceDays) return null;
  try {
    return diningDateForNextDrop(restaurant.advanceDays, scheduleDropTime);
  } catch {
    return null;
  }
}

export default function SnipePanel({ restaurants: allRestaurants, isAuthenticated, authToken, partySize: defaultPartySize, dayTimeWindows, ntfyTopic, onLog }: Props) {
  // Release times the server has watched happen fill in for ones nobody has confirmed.
  const [observed, setObserved] = useState<Record<string, ObservedDropTime>>({});
  useEffect(() => {
    apiFetch("/api/drop-times")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => { if (data?.observed) setObserved(data.observed); })
      .catch(() => {});
  }, []);
  const restaurants = useMemo(
    () => allRestaurants.map((r) => (observed[r.id] && verification[r.id]?.dropTime !== "verified" ? { ...r, bookingTime: `${formatTime12(observed[r.id].time)} ET` } : r)),
    [allRestaurants, observed],
  );

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [snipePartySize, setSnipePartySize] = useState(defaultPartySize);
  const [dates, setDates] = useState<string[]>([]);
  const [datesCustomized, setDatesCustomized] = useState(false);
  const [dateInput, setDateInput] = useState("");
  const [selectedTimes, setSelectedTimes] = useState<Set<string>>(new Set(["19:00", "19:30", "20:00"]));
  const [timesCustomized, setTimesCustomized] = useState(false);
  const [timeRadius, setTimeRadius] = useState(30);
  const [snipeWindow, setSnipeWindow] = useState(90);
  const [scheduleDropTime, setScheduleDropTime] = useState("09:00");
  const [schedulingInProgress, setSchedulingInProgress] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [dateError, setDateError] = useState("");

  const [scheduledSnipes, setScheduledSnipes] = useState<ScheduledSnipe[]>([]);
  // What Resy itself currently reports for each selected restaurant's booking window.
  const [liveWindows, setLiveWindows] = useState<Record<string, LiveWindow>>({});

  const selectedKey = Array.from(selectedIds).sort().join(",");
  useEffect(() => {
    if (!selectedKey) return;
    let cancelled = false;
    apiFetch(`/api/resy-window?ids=${encodeURIComponent(selectedKey)}&partySize=${snipePartySize}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!cancelled && data?.windows) setLiveWindows((prev) => ({ ...prev, ...data.windows }));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [selectedKey, snipePartySize]);

  /** The date the next drop will release: Resy's live answer when we have it, else computed from the data file. */
  const dropDateFor = useCallback((r: Restaurant): string | null => {
    const live = liveWindows[r.id];
    if (live?.ok) return live.nextDateToOpen;
    return getDropDate(r, scheduleDropTime);
  }, [liveWindows, scheduleDropTime]);

  // Earliest valid dining date across all selected restaurants.
  // A date is valid only if its drop hasn't already passed (date >= getDropDate).
  const minValidDate = useMemo(() => {
    if (selectedIds.size === 0) return "";
    let latest = "";
    for (const id of selectedIds) {
      const r = restaurants.find(x => x.id === id);
      if (!r?.advanceDays) continue;
      const dd = dropDateFor(r);
      if (dd && dd > latest) latest = dd;
    }
    return latest;
  }, [selectedIds, restaurants, dropDateFor]);
  const [redisAvailable, setRedisAvailable] = useState<boolean | null>(null);
  const [schedulingWarning, setSchedulingWarning] = useState<string | null>(null);
  const [scheduleError, setScheduleError] = useState<string | null>(null);

  // The party size setting loads after first render.
  useEffect(() => { setSnipePartySize(defaultPartySize); }, [defaultPartySize]);

  // Auto-derive times from settings windows when dates change (unless user customized)
  useEffect(() => {
    if (timesCustomized || !dayTimeWindows || dates.length === 0) return;
    const auto = timesFromWindows(dates, dayTimeWindows);
    if (auto.size > 0) setSelectedTimes(auto);
  }, [dates, dayTimeWindows, timesCustomized]);

  // Auto-set drop time from the selected restaurant's booking window
  useEffect(() => {
    if (selectedIds.size !== 1) return;
    const r = restaurants.find(x => x.id === Array.from(selectedIds)[0]);
    const parsed = parseBookingTimeTo24(r?.bookingTime);
    if (parsed) setScheduleDropTime(parsed);
  }, [selectedIds, restaurants]);

  // Remove any dates that are now in the past (drop already happened) when selection changes
  useEffect(() => {
    if (!minValidDate) return;
    setDates(prev => {
      const valid = prev.filter(d => d >= minValidDate);
      if (valid.length !== prev.length) setDatesCustomized(valid.length > 0);
      return valid;
    });
  }, [minValidDate]);

  // Auto-fill target dates from booking windows whenever selection changes (unless user customized)
  useEffect(() => {
    if (selectedIds.size === 0 || datesCustomized) return;
    const drops = new Set<string>();
    for (const id of selectedIds) {
      const r = restaurants.find(x => x.id === id);
      if (r) { const dd = dropDateFor(r); if (dd) drops.add(dd); }
    }
    if (drops.size > 0) setDates(Array.from(drops).sort());
  }, [selectedIds, restaurants, datesCustomized, dropDateFor]);

  const fetchScheduledSnipes = useCallback(async () => {
    try {
      const res = await apiFetch("/api/scheduled-snipes");
      if (res.ok) {
        const data = await res.json();
        setScheduledSnipes(data.snipes ?? []);
        setRedisAvailable(data.schedulingAvailable !== false);
        setSchedulingWarning(data.warning ?? null);
      }
    } catch {
      setRedisAvailable(false);
      setSchedulingWarning("Could not reach the server.");
    }
  }, []);

  // Initial fetch on mount
  useEffect(() => {
    fetchScheduledSnipes();
  }, [fetchScheduledSnipes]);

  // Polling interval — back off to 10 min when Redis is unavailable to avoid log spam
  useEffect(() => {
    if (redisAvailable === null) return;
    const ms = redisAvailable === false ? 10 * 60_000 : 60_000;
    const timer = setInterval(fetchScheduledSnipes, ms);
    return () => clearInterval(timer);
  }, [fetchScheduledSnipes, redisAvailable]);

  const toggleRestaurant = (id: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleTime = (t: string) => {
    setTimesCustomized(true);
    setSelectedTimes(prev => {
      const next = new Set(prev);
      if (next.has(t)) next.delete(t);
      else next.add(t);
      return next;
    });
  };

  const addDate = (d: string) => {
    if (!d) return;
    if (minValidDate && d < minValidDate) {
      setDateError(`Drop already passed — earliest valid date is ${formatDateShort(minValidDate)}`);
      return;
    }
    setDateError("");
    if (!dates.includes(d)) {
      setDatesCustomized(true);
      setDates(prev => [...prev, d].sort());
    }
    setDateInput("");
  };

  const removeDate = (d: string) => {
    setDatesCustomized(true);
    setDates(prev => prev.filter(x => x !== d));
  };

  const clearAllRestaurants = () => {
    setSelectedIds(new Set());
  };

  const autoFillDropDates = () => {
    const selected = restaurants.filter(r => selectedIds.has(r.id));
    const dropDates = new Set<string>(dates);
    for (const r of selected) {
      const dd = dropDateFor(r);
      if (dd) dropDates.add(dd);
    }
    setDates(Array.from(dropDates).sort());
  };

  const scheduleSnipe = async () => {
    if (selectedIds.size === 0 || dates.length === 0 || selectedTimes.size === 0 || !authToken) return;
    setSchedulingInProgress(true);
    setScheduleError(null);

    try {
      const selectedRestaurants = restaurants.filter(r => selectedIds.has(r.id));
      const res = await apiFetch("/api/scheduled-snipes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          restaurantIds: Array.from(selectedIds),
          dates: [...dates],
          preferredTimes: Array.from(selectedTimes).sort(),
          timeRadius,
          snipeWindowSeconds: snipeWindow,
          partySize: snipePartySize,
          dropTime: scheduleDropTime,
          authToken,
          ...(ntfyTopic ? { ntfyTopic } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));

      if (res.ok && data.snipe) {
        const names = selectedRestaurants.map(r => r.name).join(", ");
        onLog?.("success", `Snipe scheduled for ${formatTime12(scheduleDropTime)} New York time — ${names} · ${dates.length} date(s) · ${selectedTimes.size} time(s)`, { id: data.snipe.id });
        await fetchScheduledSnipes();
        // Reset selection so the user doesn't accidentally schedule again
        setSelectedIds(new Set());
        setDatesCustomized(false);
      } else {
        const message = data.error ?? `Could not schedule (HTTP ${res.status})`;
        setScheduleError(message);
        onLog?.("error", `Failed to schedule snipe: ${message}`);
      }
    } catch (err) {
      setScheduleError("Could not reach the server.");
      onLog?.("error", `Schedule error: ${err instanceof Error ? err.message : String(err)}`);
    }
    finally { setSchedulingInProgress(false); }
  };

  const removeScheduledSnipe = async (id: string) => {
    try {
      const res = await apiFetch(`/api/scheduled-snipes?id=${encodeURIComponent(id)}`, { method: "DELETE" });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        onLog?.("error", `Could not remove snipe: ${data.error ?? `HTTP ${res.status}`}`);
        await fetchScheduledSnipes();
        return;
      }
      setScheduledSnipes(prev => prev.filter(s => s.id !== id));
      onLog?.("info", `Snipe ${id.slice(-4)} removed`);
    } catch (err) {
      onLog?.("error", `Failed to remove snipe: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const resyRestaurants = restaurants
    .filter(r => r.resyVenueId)
    .sort((a, b) => (a.advanceDays ?? 0) - (b.advanceDays ?? 0));
  const canSchedule = isAuthenticated && selectedIds.size > 0 && selectedTimes.size > 0 && dates.length > 0 && !!authToken;
  const firstSelected = restaurants.find(r => selectedIds.has(r.id));

  const scheduleLabel = (() => {
    if (!isAuthenticated) return "Connect Resy first";
    if (selectedIds.size === 0) return "Select a restaurant above";
    if (dates.length === 0) return "Select a target date above";
    if (selectedTimes.size === 0) return "Select dining times above";
    const name = firstSelected?.name ?? "";
    const extra = selectedIds.size > 1 ? ` +${selectedIds.size - 1}` : "";
    const dateStr = dates.length === 1 ? formatDateShort(dates[0]) : `${dates.length} dates`;
    return schedulingInProgress ? "Scheduling..." : `Schedule — ${name}${extra}, ${dateStr}`;
  })();

  const sel = (active: boolean) =>
    `w-full flex items-center justify-between px-3.5 py-2.5 rounded-xl border-2 text-left transition-all ${
      active ? "border-charcoal bg-charcoal text-white" : "border-stone-100 bg-stone-50 text-charcoal hover:border-stone-300 hover:bg-white"
    }`;

  return (
    <div className="bg-white border border-stone-200 rounded-2xl overflow-hidden">
      <div className="p-4 space-y-5">

        {/* Header */}
        <div className="flex items-center justify-between">
          <div>
            <h2 className="font-serif text-lg text-charcoal">Schedule a snipe</h2>
            <p className="text-xs text-stone-600 mt-0.5">Books a Resy table the moment a restaurant releases it — runs on the server, no browser needed.</p>
          </div>
        </div>

        {/* Step 1: Restaurant */}
        <div>
          <div className="flex items-center gap-2 mb-2">
            <span className="w-5 h-5 rounded-full bg-charcoal text-white text-[10px] flex items-center justify-center font-bold shrink-0">1</span>
            <span className="text-sm font-semibold text-charcoal">Which restaurant?</span>
            {selectedIds.size > 0 && (
              <button type="button" onClick={clearAllRestaurants} className="ml-auto text-xs text-stone-700 hover:text-charcoal underline px-2 py-1.5">Clear</button>
            )}
          </div>

          {/* Pinned selected-restaurant chips — always visible above the scroll area */}
          {selectedIds.size > 0 && (
            <div className="flex flex-wrap gap-1.5 mb-2 p-2.5 bg-charcoal/5 border border-charcoal/10 rounded-xl">
              {Array.from(selectedIds).map(id => {
                const r = restaurants.find(x => x.id === id);
                if (!r) return null;
                const dropDate = dropDateFor(r);
                return (
                  <span key={id} className="inline-flex items-center gap-1.5 bg-charcoal text-white text-xs font-medium px-2.5 py-1.5 rounded-lg">
                    <span>{r.name}</span>
                    {dropDate && <span className="text-white/80 text-xs">next: {formatDateShort(dropDate)}</span>}
                    <button type="button" onClick={() => toggleRestaurant(id)} aria-label={`Remove ${r.name}`} className="text-white/80 hover:text-white leading-none -mr-1.5 w-7 h-7 flex items-center justify-center"><span aria-hidden="true">&times;</span></button>
                  </span>
                );
              })}
            </div>
          )}

          {/* What is known about each selected restaurant's release, and how well */}
          {selectedIds.size > 0 && (
            <ul className="mb-2 space-y-1 text-xs text-stone-700">
              {Array.from(selectedIds).map(id => {
                const r = restaurants.find(x => x.id === id);
                if (!r) return null;
                const live = liveWindows[id];
                const conf = verification[id]?.dropTime ?? "unknown";
                return (
                  <li key={id} className="bg-stone-50 border border-stone-200 rounded-lg px-2.5 py-1.5">
                    <strong>{r.name}:</strong>{" "}
                    {live?.ok
                      ? <>Resy books through {formatDateShort(live.lastBookableDate)} right now, so the next date to open is <strong>{formatDateShort(live.nextDateToOpen)}</strong>.</>
                      : live
                        ? <>Could not read the booking window from Resy ({live.reason}); using {r.advanceDays} days ahead from saved data.</>
                        : <>Checking Resy&apos;s booking window…</>}{" "}
                    {r.bookingTime
                      ? conf === "verified"
                        ? <>Releases at {r.bookingTime.replace(" ET", "")} New York time.</>
                        : observed[id]
                        ? <>This app saw it release around {r.bookingTime.replace(" ET", "")} New York time on {observed[id].seen} of the last {observed[id].of} timed release{observed[id].of === 1 ? "" : "s"}.</>
                        : <span className="text-amber-800">Release time {r.bookingTime.replace(" ET", "")} is unconfirmed — check the restaurant&apos;s Resy page.</span>
                      : <span className="text-amber-800">Release time unknown — set the drop time yourself from the restaurant&apos;s Resy page.</span>}
                  </li>
                );
              })}
            </ul>
          )}

          <div className="space-y-1.5 max-h-56 overflow-y-auto pr-0.5">
            {resyRestaurants.map(r => {
              const isSelected = selectedIds.has(r.id);
              // Each row is computed for that restaurant's own release time when it is known.
              const dropDate = isSelected ? dropDateFor(r) : getDropDate(r, parseBookingTimeTo24(r.bookingTime) ?? scheduleDropTime);
              return (
                <button key={r.id} type="button" aria-pressed={isSelected} onClick={() => toggleRestaurant(r.id)} className={sel(isSelected)}>
                  <span className="font-medium text-sm truncate">{r.name}</span>
                  <div className="text-right shrink-0 ml-3 leading-tight">
                    <div className={`text-xs ${isSelected ? "text-white/80" : "text-stone-600"}`}>
                      {r.bookingTime ? `${r.advanceDays}d @ ${r.bookingTime.replace(" ET", "")}` : `${r.advanceDays}d · time unknown`}
                    </div>
                    {dropDate && (
                      <div className={`text-xs font-semibold ${isSelected ? "text-white" : "text-amber-800"}`}>
                        next: {formatDateShort(dropDate)}
                      </div>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {/* Step 2: Target date */}
        <div>
          <div className="flex items-center gap-2 mb-2">
            <span className="w-5 h-5 rounded-full bg-charcoal text-white text-[10px] flex items-center justify-center font-bold shrink-0">2</span>
            <span className="text-sm font-semibold text-charcoal">Target dining date</span>
            {selectedIds.size > 0 && dates.length === 0 && (
              <button type="button" onClick={autoFillDropDates} className="ml-auto text-xs text-amber-800 hover:text-amber-900 font-medium underline px-2 py-1.5">
                Auto-fill from booking window
              </button>
            )}
          </div>
          <div className="flex gap-2 mb-2">
            <input
              type="date"
              aria-label="Dining date to add"
              value={dateInput}
              min={minValidDate || undefined}
              onChange={(e) => { setDateInput(e.target.value); setDateError(""); }}
              onKeyDown={(e) => { if (e.key === "Enter" && dateInput) addDate(dateInput); }}
              className="flex-1 px-3 py-2 border border-stone-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-gold/50"
            />
            <button type="button" onClick={() => addDate(dateInput)} disabled={!dateInput}
              className="px-4 py-2 bg-charcoal text-white rounded-lg text-sm font-medium hover:bg-charcoal/90 disabled:opacity-50">
              Add
            </button>
          </div>
          {dateError && (
            <p className="text-xs text-red-500 mb-1.5">{dateError}</p>
          )}
          {dates.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {dates.map(d => (
                <span key={d} className="inline-flex items-center gap-1 bg-stone-100 text-stone-700 px-2.5 py-1 rounded-lg text-xs">
                  {formatDateShort(d)}
                  <button type="button" onClick={() => removeDate(d)} aria-label={`Remove ${formatDateShort(d)}`} className="text-stone-600 hover:text-charcoal -mr-1.5 w-7 h-7 flex items-center justify-center"><span aria-hidden="true">&times;</span></button>
                </span>
              ))}
              {dates.length > 1 && (
                <button type="button" onClick={() => { setDates([]); setDatesCustomized(false); }} className="text-xs text-stone-700 hover:text-charcoal underline px-2 py-1.5">Clear all</button>
              )}
            </div>
          )}
        </div>

        {/* Step 3: Dining times */}
        <div>
          <div className="flex items-center gap-2 mb-2">
            <span className="w-5 h-5 rounded-full bg-charcoal text-white text-[10px] flex items-center justify-center font-bold shrink-0">3</span>
            <span className="text-sm font-semibold text-charcoal">Dining times</span>
            <span className="text-xs text-stone-600">tap to select</span>
            {timesCustomized && dayTimeWindows && (
              <button
                onClick={() => {
                  const auto = timesFromWindows(dates, dayTimeWindows);
                  if (auto.size > 0) { setSelectedTimes(auto); setTimesCustomized(false); }
                }}
                className="ml-auto text-xs text-stone-600 hover:text-stone-600 underline"
              >
                Reset to settings
              </button>
            )}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {TIME_OPTIONS.map(t => (
              <button key={t} type="button" aria-pressed={selectedTimes.has(t)} onClick={() => toggleTime(t)}
                className={`px-3 py-2 rounded-lg text-sm font-medium transition-colors ${
                  selectedTimes.has(t) ? "bg-charcoal text-white" : "bg-stone-100 text-stone-500 hover:bg-stone-200"
                }`}>
                {formatTime12(t)}
              </button>
            ))}
          </div>
          {selectedTimes.size === 0 && (
            <p className="text-xs text-stone-600 mt-1.5">Select at least one time above</p>
          )}
        </div>

        {/* Step 4: Drop time */}
        <div>
          <div className="flex items-center gap-2 mb-2">
            <span className="w-5 h-5 rounded-full bg-charcoal text-white text-[10px] flex items-center justify-center font-bold shrink-0">4</span>
            <label htmlFor="snipe-drop-time" className="text-sm font-semibold text-charcoal">Drop time (New York)</label>
            <span className="text-xs text-stone-600">when Resy opens booking</span>
          </div>
          <select id="snipe-drop-time" value={scheduleDropTime} onChange={(e) => setScheduleDropTime(e.target.value)}
            className="w-full px-3 py-2 border border-stone-200 rounded-lg text-sm bg-white focus:outline-none focus:ring-2 focus:ring-gold/50">
            {[...new Set([...DROP_TIME_OPTIONS, scheduleDropTime])].sort().map(t => (
              <option key={t} value={t}>{formatTime12(t)}</option>
            ))}
          </select>
        </div>

        {/* Party size + Advanced toggle */}
        <div className="flex items-center gap-3">
          <span className="text-xs text-stone-500 font-medium">Party:</span>
          {Array.from(new Set([2, 3, 4, snipePartySize])).sort((a, b) => a - b).map(size => (
            <button key={size} type="button" aria-pressed={snipePartySize === size} aria-label={`Party of ${size}`} onClick={() => setSnipePartySize(size)}
              className={`w-9 h-9 rounded-lg text-sm font-semibold transition-colors ${
                snipePartySize === size ? "bg-charcoal text-white" : "bg-stone-100 text-stone-500 hover:bg-stone-200"
              }`}>
              {size}
            </button>
          ))}
          <button type="button" aria-expanded={showAdvanced} onClick={() => setShowAdvanced(v => !v)} className="ml-auto text-xs text-stone-700 hover:text-charcoal underline px-2 py-2">
            {showAdvanced ? "Hide advanced" : "Advanced options"}
          </button>
        </div>

        {/* Advanced options */}
        {showAdvanced && (
          <div className="grid grid-cols-2 gap-3 bg-stone-50 border border-stone-100 rounded-xl p-3">
            <div>
              <label htmlFor="snipe-radius" className="block text-xs text-stone-600 mb-1">Time flexibility</label>
              <select id="snipe-radius" value={timeRadius} onChange={(e) => setTimeRadius(Number(e.target.value))}
                className="w-full px-2 py-2 border border-stone-200 rounded-lg text-xs bg-white focus:outline-none focus:ring-2 focus:ring-gold/50">
                <option value={15}>±15 min</option>
                <option value={30}>±30 min</option>
                <option value={60}>±60 min</option>
                <option value={120}>±2 hrs</option>
              </select>
            </div>
            <div>
              <label htmlFor="snipe-window" className="block text-xs text-stone-600 mb-1">Snipe window</label>
              <select id="snipe-window" value={snipeWindow} onChange={(e) => setSnipeWindow(Number(e.target.value))}
                className="w-full px-2 py-2 border border-stone-200 rounded-lg text-xs bg-white focus:outline-none focus:ring-2 focus:ring-gold/50">
                <option value={30}>30 sec</option>
                <option value={60}>60 sec</option>
                <option value={90}>90 sec</option>
                <option value={120}>2 min</option>
              </select>
            </div>
          </div>
        )}

        {/* Date mismatch warning: target dates don't align with any restaurant's drop date */}
        {(() => {
          if (selectedIds.size === 0 || dates.length === 0) return null;
          const mismatches = Array.from(selectedIds)
            .map(id => restaurants.find(r => r.id === id))
            .filter((r): r is NonNullable<typeof r> => !!r && !!r.bookingTime && !!r.advanceDays)
            .map(r => {
              const dropDate = dropDateFor(r);
              if (!dropDate) return null;
              return dates.includes(dropDate) ? null : { name: r.name, dropDate, bookingTime: r.bookingTime! };
            })
            .filter((x): x is NonNullable<typeof x> => x !== null);
          if (mismatches.length === 0) return null;
          return (
            <div className="bg-amber-50 border border-amber-200 rounded-xl px-3.5 py-3 space-y-1.5">
              <p className="text-xs font-semibold text-amber-800">Date mismatch — slots won&apos;t drop on your target date</p>
              {mismatches.map(m => (
                <p key={m.name} className="text-xs text-amber-700">
                  <span className="font-medium">{m.name}</span> drops <span className="font-medium">{formatDateShort(m.dropDate)}</span> at {m.bookingTime} — that&apos;s not in your target dates. Add {formatDateShort(m.dropDate)} to catch the drop.
                </p>
              ))}
            </div>
          );
        })()}

        {/* What will happen */}
        {canSchedule && (
          <div className="bg-stone-50 border border-stone-200 rounded-xl px-3.5 py-3 text-xs text-stone-700 leading-relaxed">
            At <strong>{formatTime12(scheduleDropTime)} New York time</strong> the server polls Resy for {snipeWindow} seconds and books the <strong>first table for {snipePartySize}</strong> within ±{timeRadius} min of {Array.from(selectedTimes).sort().map(formatTime12).join(", ")} on {dates.map(formatDateShort).join(", ")}.
            It books at most one table, on your Resy account, with your card on file{ntfyTopic ? ", and pushes the result to your ntfy topic" : ""}. Resy may still refuse the server; the result line below will say so.
          </div>
        )}

        {/* Primary action */}
        {redisAvailable === false ? (
          <div role="alert" className="w-full py-3 px-3 text-center text-xs text-amber-900 bg-amber-50 border border-amber-300 rounded-xl">
            {schedulingWarning ?? "Scheduling is unavailable on this server."}
          </div>
        ) : (
          <button type="button" onClick={scheduleSnipe} disabled={!canSchedule || schedulingInProgress}
            className="w-full py-3.5 bg-charcoal text-white rounded-xl text-sm font-semibold hover:bg-charcoal/90 transition-colors disabled:opacity-50 disabled:cursor-not-allowed">
            {scheduleLabel}
          </button>
        )}
        {scheduleError && <p role="alert" className="text-sm text-red-600">{scheduleError}</p>}

        <TimerTest />

        {/* Scheduled snipes list */}
        {scheduledSnipes.length > 0 && (
          <section aria-label="Scheduled snipes" className="border border-stone-200 rounded-xl overflow-hidden">
            <div className="bg-stone-50 px-3 py-2 border-b border-stone-200">
              <h3 className="text-xs font-semibold text-stone-700">Your snipes ({scheduledSnipes.length})</h3>
            </div>
            <ul className="divide-y divide-stone-100">
              {scheduledSnipes.map(snipe => (
                <li key={snipe.id} className="px-3 py-2.5 flex items-start gap-3">
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium text-stone-800 break-words">
                      {snipe.restaurantNames.join(", ")}
                    </p>
                    <p className="text-xs text-stone-600">
                      {snipe.dates.map(d => formatDateShort(d)).join(", ")} · party of {snipe.partySize} · drop {new Date(snipe.dropAt).toLocaleString("en-US", { timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} NY
                    </p>
                    {snipe.result && <p className={`text-xs mt-0.5 break-words ${snipe.status === "completed" ? "text-emerald-700" : "text-red-700"}`}>{snipe.result}</p>}
                  </div>
                  <span className={`text-[11px] px-2 py-0.5 rounded-full font-medium shrink-0 ${
                    snipe.status === "waiting" ? "bg-blue-100 text-blue-800" :
                    snipe.status === "running" ? "bg-amber-100 text-amber-800" :
                    snipe.status === "completed" ? "bg-emerald-100 text-emerald-800" : "bg-red-100 text-red-800"
                  }`}>{snipe.status === "completed" ? "booked" : snipe.status === "failed" ? "not booked" : snipe.status}</span>
                  {snipe.status !== "running" && (
                    <button type="button" onClick={() => removeScheduledSnipe(snipe.id)}
                      aria-label={`${snipe.status === "waiting" ? "Cancel" : "Remove"} snipe for ${snipe.restaurantNames.join(", ")}`}
                      className="w-9 h-9 -my-1 flex items-center justify-center text-stone-500 hover:text-red-600 shrink-0">
                      <span aria-hidden="true" className="text-lg leading-none">&times;</span>
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </div>
  );
}
