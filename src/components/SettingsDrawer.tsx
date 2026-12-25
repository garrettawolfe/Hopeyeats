"use client";

import { useEffect, useId, useRef, useState } from "react";
import { restaurants } from "@/data/restaurants";
import BackgroundAlertsCard from "@/components/BackgroundAlertsCard";
import ResyConnectCard from "@/components/ResyConnectCard";
import ResyCookieSync from "@/components/ResyCookieSync";
import { apiFetch } from "@/lib/clientApi";
import { parseBookingTimeTo24 } from "@/lib/nyTime";
import { SETTINGS_DAYS, type AppSettings } from "@/lib/settings";
import type { BackgroundAlerts } from "@/lib/useBackgroundAlerts";
import { DEFAULT_DAY_WINDOW } from "@/lib/slotFilters";
import type { UseResyAuth } from "@/lib/useResyAuth";

interface Props {
  open: boolean;
  onClose: () => void;
  settings: AppSettings;
  onSettingsChange: (patch: Partial<AppSettings>) => void;
  resy: UseResyAuth;
  profile: string;
  alerts: BackgroundAlerts;
  /** restaurants whose lightning bolt is on */
  autoBookIds: string[];
}

interface CookieStatus {
  synced: boolean;
  syncedAt?: string;
  cookieCount?: number;
}

interface WorkerStatus {
  reachable?: boolean;
  configured?: boolean;
  reason?: string;
  hasAuth?: boolean;
  hasNtfy?: boolean;
  updatedAt?: string;
  restaurants?: Array<{ id: string; name: string; dropTime: string; advanceDays: number; partySize: number }>;
  recentLog?: Array<{ ts: string; type: string; restaurantName?: string; date?: string; time?: string; reason?: string }>;
}

const workerCandidates = restaurants.filter(
  (r) => (r.reservationMethod === "resy" || r.reservationMethod === "both") && r.resyVenueId,
);

function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (next: boolean) => void; label: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className={`relative shrink-0 w-11 h-6 rounded-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-charcoal ${checked ? "bg-charcoal" : "bg-stone-400"}`}
    >
      <span aria-hidden="true" className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white shadow transition-transform ${checked ? "translate-x-5" : ""}`} />
    </button>
  );
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return <h3 className="text-sm font-semibold text-charcoal uppercase tracking-wider mb-2">{children}</h3>;
}

function randomTopic(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return `eats-${Array.from(bytes, (b) => (b % 36).toString(36)).join("")}`;
}

export default function SettingsDrawer({ open, onClose, settings, onSettingsChange, resy, profile, alerts, autoBookIds }: Props) {
  const titleId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);
  const lastFocused = useRef<HTMLElement | null>(null);
  // The parent passes a new function on every render; depending on it below would steal focus on each keystroke.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const [showCookieSync, setShowCookieSync] = useState(false);
  const [resyCookies, setResyCookies] = useState<CookieStatus>({ synced: false });
  const [otCookies, setOtCookies] = useState<CookieStatus>({ synced: false });
  const [otScript, setOtScript] = useState<string | null>(null);
  const [otPaste, setOtPaste] = useState("");
  const [otMessage, setOtMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [otBusy, setOtBusy] = useState(false);
  const [showOtSync, setShowOtSync] = useState(false);

  const [workerOpen, setWorkerOpen] = useState(false);
  const [workerStatus, setWorkerStatus] = useState<WorkerStatus | null>(null);
  const [workerSyncing, setWorkerSyncing] = useState(false);
  const [workerResult, setWorkerResult] = useState<{ ok: boolean; text: string; rejected?: Array<{ name: string; reason: string }>; notes?: string[] } | null>(null);

  const [newBlackoutDate, setNewBlackoutDate] = useState("");
  const [newBlackoutNote, setNewBlackoutNote] = useState("");
  const [notifPermission, setNotifPermission] = useState<string>("unsupported");

  const refreshAlerts = alerts.refresh;
  const toggleServerBooking = (next: boolean) => {
    if (alerts.busy) return;
    if (!next) return void alerts.turnBookingOff();
    if (!resy.isConnected || !resy.authToken) return;
    if (settings.preferredDays.length === 0) return window.alert("Pick your preferred days and hours first. The server only books inside them.");
    const days = settings.preferredDays.map((d) => `${d.slice(0, 3)} ${settings.dayTimeWindows[d]?.start ?? ""}-${settings.dayTimeWindows[d]?.end ?? ""}`).join(", ");
    const ok = window.confirm(
      "Let the server book for you?\n\n" +
        `For each restaurant with auto-book on, it books the first table for ${settings.partySize} on ${days} on your Resy account, without asking, even when this page is closed. ` +
        "Cancellation fees may apply. Resy's terms do not allow automated booking, so this carries some risk to your Resy account.",
    );
    if (ok) void alerts.turnBookingOn(resy.authToken, autoBookIds);
  };
  const loadStatuses = () => {
    apiFetch("/api/resy-cookies").then((r) => r.json()).then(setResyCookies).catch(() => {});
    apiFetch("/api/ot-cookies").then((r) => r.json()).then(setOtCookies).catch(() => {});
    apiFetch("/api/cf-sync").then((r) => r.json()).then(setWorkerStatus).catch(() => setWorkerStatus({ reachable: false, reason: "Could not load Worker status." }));
  };

  useEffect(() => {
    if (!open) return;
    lastFocused.current = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    setNotifPermission(typeof Notification === "undefined" ? "unsupported" : Notification.permission);
    loadStatuses();
    refreshAlerts();
    const statusTimer = setInterval(refreshAlerts, 30_000);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCloseRef.current();
    };
    document.addEventListener("keydown", onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      clearInterval(statusTimer);
      document.body.style.overflow = prevOverflow;
      lastFocused.current?.focus?.();
    };
  }, [open, refreshAlerts]);

  if (!open) return null;

  const update = onSettingsChange;

  const toggleDay = (day: string) => {
    if (settings.preferredDays.includes(day)) {
      update({ preferredDays: settings.preferredDays.filter((d) => d !== day) });
    } else {
      // Give the day an explicit window right away so what is shown is what is used.
      update({
        preferredDays: [...settings.preferredDays, day],
        dayTimeWindows: { ...settings.dayTimeWindows, [day]: settings.dayTimeWindows[day] ?? { ...DEFAULT_DAY_WINDOW } },
      });
    }
  };

  // ── OpenTable cookie sync ──
  const generateOtScript = async () => {
    setOtBusy(true);
    setOtMessage(null);
    try {
      const res = await apiFetch("/api/sync-token", { method: "POST" });
      const data = (await res.json()) as { token?: string; error?: string };
      if (!res.ok || !data.token) {
        setOtMessage({ ok: false, text: data.error ?? "Could not create a sync token." });
        return;
      }
      const endpoint = `${window.location.origin}/api/ot-cookies`;
      setOtScript(
        `(function(){fetch(${JSON.stringify(endpoint)},{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({cookies:document.cookie,syncToken:${JSON.stringify(data.token)}})}).then(function(r){return r.json()}).then(function(d){alert(d.ok?"Synced "+d.count+" OpenTable cookies.":"Sync failed: "+d.error)}).catch(function(e){alert("Sync failed: "+e.message)})})();`,
      );
    } catch {
      setOtMessage({ ok: false, text: "Network error." });
    } finally {
      setOtBusy(false);
    }
  };

  const submitOtPaste = async () => {
    const raw = otPaste.trim();
    if (!raw) return;
    let cookies = raw;
    if (raw.startsWith("{")) {
      try {
        const parsed = JSON.parse(raw) as { cookies?: unknown };
        if (typeof parsed.cookies !== "string") throw new Error("missing cookies");
        cookies = parsed.cookies;
      } catch {
        setOtMessage({ ok: false, text: "That is not valid JSON with a \"cookies\" field. Paste the output of document.cookie instead." });
        return;
      }
    }
    setOtBusy(true);
    setOtMessage(null);
    try {
      const res = await apiFetch("/api/ot-cookies", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cookies }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; count?: number; error?: string };
      if (res.ok && data.ok) {
        setOtMessage({ ok: true, text: `Saved ${data.count} cookies.` });
        setOtPaste("");
        loadStatuses();
      } else {
        setOtMessage({ ok: false, text: data.error ?? `Save failed (HTTP ${res.status}).` });
      }
    } catch {
      setOtMessage({ ok: false, text: "Network error." });
    } finally {
      setOtBusy(false);
    }
  };

  const clearCookies = async (endpoint: string) => {
    await apiFetch(endpoint, { method: "DELETE" }).catch(() => {});
    loadStatuses();
  };

  // ── Worker ──
  const toggleWorkerRestaurant = (id: string) => {
    const ids = settings.workerRestaurantIds.includes(id)
      ? settings.workerRestaurantIds.filter((x) => x !== id)
      : [...settings.workerRestaurantIds, id];
    update({ workerRestaurantIds: ids });
  };

  const syncWorker = async () => {
    if (!resy.authToken) return;
    setWorkerSyncing(true);
    setWorkerResult(null);
    try {
      const res = await apiFetch("/api/cf-sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          authToken: resy.authToken,
          ntfyTopic: settings.ntfyEnabled ? settings.ntfyTopic : undefined,
          restaurants: settings.workerRestaurantIds.map((id) => ({ id, partySize: settings.partySize })),
          prefs: { preferredDays: settings.preferredDays, dayTimeWindows: settings.dayTimeWindows, blackoutDates: settings.blackoutDates },
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; restaurantCount?: number; rejected?: Array<{ name: string; reason: string }>; notes?: string[] };
      if (res.ok && data.ok) {
        setWorkerResult({ ok: true, text: `Synced ${data.restaurantCount} restaurant${data.restaurantCount !== 1 ? "s" : ""} to the Worker.`, rejected: data.rejected, notes: data.notes });
        loadStatuses();
      } else {
        setWorkerResult({ ok: false, text: data.error ?? `Sync failed (HTTP ${res.status}).` });
      }
    } catch {
      setWorkerResult({ ok: false, text: "Network error." });
    } finally {
      setWorkerSyncing(false);
    }
  };

  const workerReady = Boolean(workerStatus?.reachable && workerStatus.reason === undefined);
  const inputClass = "w-full px-3 py-2 border border-stone-300 rounded-lg text-base sm:text-sm focus:outline-none focus:ring-2 focus:ring-gold/60";

  return (
    <>
      <ResyCookieSync
        open={showCookieSync}
        onClose={() => {
          setShowCookieSync(false);
          loadStatuses();
        }}
      />

      <div className="fixed inset-0 bg-black/40 z-40" onClick={onClose} aria-hidden="true" />

      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="fixed right-0 top-0 bottom-0 w-full max-w-md bg-white z-50 shadow-2xl overflow-y-auto overscroll-contain"
      >
        <div className="p-4 sm:p-6">
          <div className="flex items-center justify-between mb-6">
            <h2 id={titleId} className="text-lg font-semibold text-charcoal">Settings</h2>
            <button
              ref={closeRef}
              type="button"
              onClick={onClose}
              aria-label="Close settings"
              className="w-10 h-10 flex items-center justify-center hover:bg-stone-100 rounded-lg transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-charcoal"
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>

          <p className="text-xs text-stone-600 mb-6">
            Signed in as <strong>{profile}</strong>. Settings and your Resy login are saved in this browser only, under that name.
          </p>

          {/* Resy */}
          <section className="mb-7">
            <SectionTitle>Resy account</SectionTitle>
            <ResyConnectCard
              resy={resy}
              connectedExtras={
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-2">
                  <button type="button" onClick={() => setShowCookieSync(true)} className="text-xs text-stone-700 underline py-1">
                    Sync resy.com cookies (optional)
                  </button>
                  <span className="text-xs text-stone-600">
                    {resyCookies.synced ? `${resyCookies.cookieCount} cookies saved` : "none saved"}
                  </span>
                  {resyCookies.synced && (
                    <button type="button" onClick={() => clearCookies("/api/resy-cookies")} className="text-xs text-stone-600 underline py-1">
                      Remove
                    </button>
                  )}
                </div>
              }
            />
          </section>

          {/* Preferences */}
          <section className="mb-7">
            <SectionTitle>Dining preferences</SectionTitle>
            <div className="space-y-4">
              <div role="group" aria-label="Party size">
                <p className="text-xs text-stone-600 mb-1.5">Party size</p>
                <div className="flex gap-1.5">
                  {[1, 2, 3, 4, 5, 6].map((n) => (
                    <button
                      key={n}
                      type="button"
                      aria-pressed={settings.partySize === n}
                      aria-label={`Party of ${n}`}
                      onClick={() => update({ partySize: n })}
                      className={`w-10 h-10 rounded-lg text-sm font-medium transition-colors ${settings.partySize === n ? "bg-charcoal text-white" : "bg-stone-100 text-stone-700 hover:bg-stone-200"}`}
                    >
                      {n}
                    </button>
                  ))}
                </div>
              </div>

              <div role="group" aria-label="Preferred days">
                <p className="text-xs text-stone-600 mb-1.5">Preferred days</p>
                <div className="flex gap-1">
                  {SETTINGS_DAYS.map((d) => (
                    <button
                      key={d.key}
                      type="button"
                      aria-pressed={settings.preferredDays.includes(d.key)}
                      onClick={() => toggleDay(d.key)}
                      className={`flex-1 py-2.5 rounded-lg text-xs font-medium transition-colors ${settings.preferredDays.includes(d.key) ? "bg-charcoal text-white" : "bg-stone-100 text-stone-700 hover:bg-stone-200"}`}
                    >
                      {d.label}
                    </button>
                  ))}
                </div>
                {settings.preferredDays.length === 0 && (
                  <p className="text-xs text-amber-800 mt-1.5">No days selected: every day and time is shown, and auto-book stays off.</p>
                )}
              </div>

              {settings.preferredDays.length > 0 && (
                <div>
                  <p className="text-xs text-stone-600 mb-2">Time windows (earliest – latest seating)</p>
                  <div className="space-y-1.5">
                    {SETTINGS_DAYS.filter((d) => settings.preferredDays.includes(d.key)).map((d) => {
                      const tw = settings.dayTimeWindows[d.key] ?? DEFAULT_DAY_WINDOW;
                      const setWindow = (patch: Partial<typeof tw>) =>
                        update({ dayTimeWindows: { ...settings.dayTimeWindows, [d.key]: { ...tw, ...patch } } });
                      return (
                        <div key={d.key} className="flex items-center gap-2">
                          <span className="text-xs font-medium text-charcoal w-9">{d.label}</span>
                          <input
                            type="time"
                            aria-label={`${d.label} earliest time`}
                            value={tw.start}
                            onChange={(e) => e.target.value && setWindow({ start: e.target.value })}
                            className="flex-1 min-w-0 px-2 py-2 border border-stone-300 rounded text-sm"
                          />
                          <span className="text-xs text-stone-500" aria-hidden="true">–</span>
                          <input
                            type="time"
                            aria-label={`${d.label} latest time`}
                            value={tw.end}
                            onChange={(e) => e.target.value && setWindow({ end: e.target.value })}
                            className="flex-1 min-w-0 px-2 py-2 border border-stone-300 rounded text-sm"
                          />
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          </section>

          {/* Blackout dates */}
          <section className="mb-7">
            <SectionTitle>Blackout dates</SectionTitle>
            <p className="text-xs text-stone-600 mb-2">Dates never shown, notified or auto-booked.</p>
            <ul className="space-y-2 mb-2">
              {settings.blackoutDates.map((bd) => (
                <li key={bd.date} className="flex items-center gap-2 bg-stone-50 rounded-lg pl-3 pr-1 py-1">
                  <span className="text-xs font-medium text-charcoal">{bd.date}</span>
                  {bd.note && <span className="text-xs text-stone-600 truncate flex-1">{bd.note}</span>}
                  <button
                    type="button"
                    aria-label={`Remove blackout date ${bd.date}`}
                    onClick={() => update({ blackoutDates: settings.blackoutDates.filter((b) => b.date !== bd.date) })}
                    className="ml-auto w-9 h-9 flex items-center justify-center text-stone-500 hover:text-red-600 shrink-0"
                  >
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                    </svg>
                  </button>
                </li>
              ))}
            </ul>
            <div className="flex flex-wrap gap-1.5">
              <input
                type="date"
                aria-label="Blackout date"
                value={newBlackoutDate}
                onChange={(e) => setNewBlackoutDate(e.target.value)}
                className="flex-1 min-w-[9rem] px-2 py-2 border border-stone-300 rounded-lg text-sm"
              />
              <input
                type="text"
                aria-label="Note (optional)"
                placeholder="Note (optional)"
                value={newBlackoutNote}
                onChange={(e) => setNewBlackoutNote(e.target.value)}
                className="flex-1 min-w-[8rem] px-2 py-2 border border-stone-300 rounded-lg text-sm"
              />
              <button
                type="button"
                disabled={!newBlackoutDate}
                onClick={() => {
                  if (!newBlackoutDate) return;
                  const rest = settings.blackoutDates.filter((b) => b.date !== newBlackoutDate);
                  update({ blackoutDates: [...rest, { date: newBlackoutDate, note: newBlackoutNote }].sort((a, b) => a.date.localeCompare(b.date)) });
                  setNewBlackoutDate("");
                  setNewBlackoutNote("");
                }}
                className="px-4 py-2 bg-charcoal text-white rounded-lg text-sm font-medium hover:bg-charcoal/80 disabled:opacity-50"
              >
                Add
              </button>
            </div>
          </section>

          {/* Auto-book */}
          <section className="mb-7">
            <SectionTitle>Auto-book (Resy)</SectionTitle>
            <div className="p-3 bg-stone-50 rounded-xl text-xs text-stone-700 space-y-1.5 leading-relaxed">
              <p>Tap the lightning bolt on a Resy restaurant card to turn it on for that restaurant.</p>
              <p>
                It books the first table for your party size on a preferred day inside that day&apos;s time window — including one that is already open — then turns itself off for that restaurant.
                It will not book if you already hold a reservation there, or another one in the same meal period that day.
              </p>
              <p>{alerts.bookingOn ? "The server is doing this for you, even with this page closed." : <><strong>It only runs while the Live page is open in a browser.</strong> To keep it going with the page closed, switch on &quot;Book for me with this page closed&quot; under Notifications.</>} To book at a known drop time, use the Snipe tab.</p>
            </div>
          </section>

          {/* Notifications */}
          <section className="mb-7">
            <SectionTitle>Notifications</SectionTitle>
            <div className="space-y-3">
              <div className="p-3 bg-stone-50 rounded-xl">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <p className="text-sm font-medium text-charcoal">Browser notifications</p>
                    <p className="text-xs text-stone-600">Desktop only, and only while this page is open.</p>
                  </div>
                  <Toggle
                    label="Browser notifications"
                    checked={settings.browserNotificationsEnabled}
                    onChange={(next) => {
                      if (next && typeof Notification !== "undefined" && Notification.permission === "default") {
                        Notification.requestPermission().then(setNotifPermission).catch(() => {});
                      }
                      update({ browserNotificationsEnabled: next });
                    }}
                  />
                </div>
                {settings.browserNotificationsEnabled && notifPermission !== "granted" && (
                  <div className="text-xs text-amber-800 mt-2">
                    {notifPermission === "unsupported" ? (
                      <p>This browser does not support page notifications (typical on phones). Use ntfy below for phone alerts.</p>
                    ) : notifPermission === "denied" ? (
                      <p>Notifications are blocked for this site in your browser settings.</p>
                    ) : (
                      <button
                        type="button"
                        onClick={() => Notification.requestPermission().then(setNotifPermission).catch(() => {})}
                        className="px-3 py-1.5 bg-white border border-amber-300 rounded-lg font-medium text-amber-900"
                      >
                        Allow notifications in this browser
                      </button>
                    )}
                  </div>
                )}
              </div>

              <div className="p-3 bg-stone-50 rounded-xl space-y-2">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <p className="text-sm font-medium text-charcoal">Phone push via ntfy</p>
                    <p className="text-xs text-stone-600">Free ntfy app (iOS / Android). Used for new tables, snipe results and the Worker.</p>
                  </div>
                  <Toggle label="ntfy push" checked={settings.ntfyEnabled} onChange={(next) => {
                    update({ ntfyEnabled: next, ...(next && !settings.ntfyTopic ? { ntfyTopic: randomTopic() } : {}) });
                    if (!next && alerts.status?.enabled) alerts.turnOff();
                  }} />
                </div>
                {settings.ntfyEnabled && (
                  <div>
                    <label htmlFor="ntfy-topic" className="text-xs text-stone-600 block mb-1">Topic name (letters, numbers, - and _)</label>
                    <input
                      id="ntfy-topic"
                      type="text"
                      autoComplete="off"
                      autoCapitalize="none"
                      placeholder="pick-something-hard-to-guess"
                      value={settings.ntfyTopic}
                      onChange={(e) => update({ ntfyTopic: e.target.value.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64) })}
                      className={inputClass}
                    />
                    <p className="text-xs text-stone-600 mt-1 mb-3">
                      Install the free ntfy app, tap +, and subscribe to exactly this topic. Anyone who knows the name can read the alerts, so keep it long and random.
                    </p>
                    <BackgroundAlertsCard
                      alerts={alerts}
                      topicReady={settings.ntfyTopic.length > 0}
                      toggle={<Toggle label="Alerts with this page closed" checked={alerts.status?.enabled === true} onChange={(next) => { if (!alerts.busy) void (next ? alerts.turnOn() : alerts.turnOff()); }} />}
                      resyConnected={resy.isConnected}
                      autoBookCount={autoBookIds.length}
                      bookingToggle={<Toggle label="Book for me with this page closed" checked={alerts.bookingOn} onChange={toggleServerBooking} />}
                    />
                  </div>
                )}
              </div>

              <div className="p-3 bg-stone-50 rounded-xl space-y-2">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <p className="text-sm font-medium text-charcoal">Webhook</p>
                    <p className="text-xs text-stone-600">Discord, Slack, or any https endpoint.</p>
                  </div>
                  <Toggle label="Webhook" checked={settings.webhookEnabled} onChange={(next) => update({ webhookEnabled: next })} />
                </div>
                {settings.webhookEnabled && (
                  <div className="space-y-1.5">
                    <div className="flex gap-1" role="group" aria-label="Webhook type">
                      {(["discord", "slack", "generic"] as const).map((t) => (
                        <button
                          key={t}
                          type="button"
                          aria-pressed={settings.webhookType === t}
                          onClick={() => update({ webhookType: t })}
                          className={`flex-1 py-2 rounded text-xs font-medium transition-colors ${settings.webhookType === t ? "bg-charcoal text-white" : "bg-stone-200 text-stone-700 hover:bg-stone-300"}`}
                        >
                          {t === "generic" ? "Generic" : t.charAt(0).toUpperCase() + t.slice(1)}
                        </button>
                      ))}
                    </div>
                    <label htmlFor="webhook-url" className="sr-only">Webhook URL</label>
                    <input
                      id="webhook-url"
                      type="url"
                      autoComplete="off"
                      placeholder="https://…"
                      value={settings.webhookUrl}
                      onChange={(e) => update({ webhookUrl: e.target.value.trim() })}
                      className={`${inputClass} font-mono`}
                    />
                    {settings.webhookUrl && !settings.webhookUrl.startsWith("https://") && (
                      <p className="text-xs text-amber-800">Must start with https:// or it will be ignored.</p>
                    )}
                  </div>
                )}
              </div>
            </div>
          </section>

          {/* Other platforms */}
          <section className="mb-7">
            <SectionTitle>OpenTable, SevenRooms, DoorDash</SectionTitle>
            <div className="p-3 bg-stone-50 rounded-xl text-xs text-stone-700 space-y-1.5 leading-relaxed">
              <p><strong>SevenRooms:</strong> open tables are read from SevenRooms&apos; public booking widget about every 5 minutes. Booking happens on SevenRooms.</p>
              <p><strong>OpenTable:</strong> OpenTable usually blocks requests from servers. When it does, the card says so and links to OpenTable — use OpenTable&apos;s own &quot;notify me&quot; alerts for those restaurants.</p>
              <p><strong>DoorDash:</strong> its restaurants here are checked through SevenRooms, which runs their bookings.</p>
              <p>None of these can be booked or sniped from this app.</p>
            </div>

            <button
              type="button"
              onClick={() => setShowOtSync((v) => !v)}
              aria-expanded={showOtSync}
              className="mt-2 text-xs text-stone-700 underline py-2"
            >
              {showOtSync ? "Hide" : "Show"} experimental OpenTable cookie sync
            </button>
            {showOtSync && (
              <div className="mt-1 p-3 bg-blue-50 border border-blue-200 rounded-xl space-y-2 text-xs text-blue-900">
                <p>
                  <strong>Experimental and unproven.</strong> This sends the cookies your browser has for opentable.com to this server, which then includes them in its availability requests.
                  It has not been shown to get past OpenTable&apos;s blocking. A script can only read <code>document.cookie</code>, which leaves out HttpOnly cookies (including sign-in cookies), so the server never receives your full session.
                  Cookies are kept for 24 hours.
                </p>
                <p>
                  Status: {otCookies.synced ? `${otCookies.cookieCount} cookies saved` : "nothing saved"}
                  {otCookies.synced && (
                    <button type="button" onClick={() => clearCookies("/api/ot-cookies")} className="ml-2 underline px-1 py-1">Remove</button>
                  )}
                </p>
                <ol className="list-decimal list-inside space-y-1">
                  <li>
                    <button type="button" onClick={generateOtScript} disabled={otBusy} className="px-3 py-1.5 bg-white border border-blue-300 rounded-lg font-medium disabled:opacity-50">
                      Generate a sync script
                    </button>{" "}
                    (works for 10 minutes).
                  </li>
                  <li>Open <a href="https://www.opentable.com" target="_blank" rel="noopener noreferrer" className="underline font-medium">opentable.com</a> on a desktop browser, then DevTools → Console.</li>
                  <li>Paste the script and press Enter. An alert says whether it worked.</li>
                </ol>
                {otScript && (
                  <div>
                    <textarea
                      readOnly
                      aria-label="OpenTable sync script"
                      value={otScript}
                      rows={4}
                      onFocus={(e) => e.currentTarget.select()}
                      className="w-full p-2 border border-blue-200 rounded-lg bg-white font-mono text-[11px] text-stone-700 break-all"
                    />
                    <button
                      type="button"
                      onClick={() => navigator.clipboard?.writeText(otScript).then(() => setOtMessage({ ok: true, text: "Script copied." })).catch(() => setOtMessage({ ok: false, text: "Could not copy — select the text and copy it manually." }))}
                      className="mt-1 px-3 py-1.5 bg-white border border-blue-300 rounded-lg font-medium"
                    >
                      Copy script
                    </button>
                  </div>
                )}
                <div>
                  <label htmlFor="ot-paste" className="block mb-1">Or paste the output of <code>document.cookie</code> from opentable.com:</label>
                  <textarea
                    id="ot-paste"
                    value={otPaste}
                    onChange={(e) => setOtPaste(e.target.value)}
                    rows={2}
                    spellCheck={false}
                    className="w-full p-2 border border-blue-200 rounded-lg bg-white font-mono text-[11px] text-stone-700"
                  />
                  <button
                    type="button"
                    onClick={submitOtPaste}
                    disabled={otBusy || !otPaste.trim()}
                    className="mt-1 px-3 py-1.5 bg-charcoal text-white rounded-lg font-medium disabled:opacity-50"
                  >
                    Save cookies
                  </button>
                </div>
                {otMessage && (
                  <p role={otMessage.ok ? "status" : "alert"} className={otMessage.ok ? "text-emerald-800" : "text-red-700"}>{otMessage.text}</p>
                )}
              </div>
            )}
          </section>

          {/* Drop-time Worker */}
          <section className="mb-6">
            <button
              type="button"
              onClick={() => setWorkerOpen((v) => !v)}
              aria-expanded={workerOpen}
              className="w-full flex items-center justify-between py-1"
            >
              <span className="flex items-center gap-2">
                <span className="text-sm font-semibold text-charcoal uppercase tracking-wider">Drop-time Worker</span>
                <span className={`text-[11px] px-1.5 py-0.5 rounded-full ${workerReady && workerStatus?.hasAuth ? "bg-emerald-100 text-emerald-800" : "bg-stone-200 text-stone-700"}`}>
                  {workerStatus === null ? "checking" : !workerReady ? "not set up" : workerStatus.hasAuth ? `${workerStatus.restaurants?.length ?? 0} synced` : "nothing synced"}
                </span>
              </span>
              <svg className={`w-4 h-4 text-stone-600 transition-transform ${workerOpen ? "rotate-180" : ""}`} fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
              </svg>
            </button>

            {workerOpen && (
              <div className="space-y-3 mt-2">
                <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-900 space-y-1.5 leading-relaxed">
                  <p>
                    An optional Cloudflare Worker that tries to book at a restaurant&apos;s drop time <strong>every day</strong>, with no browser open, for as long as the restaurant stays synced.
                  </p>
                  <p>
                    It books one table inside your time window for that weekday, only on your preferred days, and never if you already hold a reservation that evening. It has not been verified end to end, and Resy may refuse Cloudflare&apos;s servers.
                    Do not also schedule a Snipe for the same restaurant and date.
                  </p>
                </div>

                {!workerReady ? (
                  <div className="p-3 bg-stone-50 rounded-xl text-xs text-stone-700 space-y-1">
                    <p className="font-medium">Not available: {workerStatus?.reason ?? "checking…"}</p>
                    <p>Setup is in <code className="bg-stone-200 px-1 rounded">cf-worker/README.md</code>: deploy the Worker, set its RELAY_SECRET, and set RESY_RELAY_URL and RESY_RELAY_SECRET on this server.</p>
                  </div>
                ) : (
                  <>
                    <fieldset>
                      <legend className="text-xs text-stone-600 mb-2">
                        Restaurants to book at drop time (party of {settings.partySize}). Only restaurants with a known fixed drop time can be synced.
                      </legend>
                      <div className="space-y-1.5 max-h-64 overflow-y-auto">
                        {workerCandidates.map((r) => {
                          const dropTime = parseBookingTimeTo24(r.bookingTime);
                          const checked = settings.workerRestaurantIds.includes(r.id);
                          return (
                            <label
                              key={r.id}
                              className={`flex items-center gap-3 p-2 rounded-lg border ${!dropTime ? "border-stone-200 bg-stone-50 opacity-60" : checked ? "border-charcoal bg-charcoal/5" : "border-stone-200"}`}
                            >
                              <input
                                type="checkbox"
                                checked={checked && Boolean(dropTime)}
                                disabled={!dropTime}
                                onChange={() => toggleWorkerRestaurant(r.id)}
                                className="w-5 h-5 accent-charcoal shrink-0"
                              />
                              <span className="min-w-0">
                                <span className="block text-sm font-medium text-charcoal truncate">{r.name}</span>
                                <span className="block text-xs text-stone-600">
                                  {dropTime ? `${r.bookingTime} · ${r.advanceDays} days ahead` : "no fixed drop time known"}
                                </span>
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    </fieldset>

                    <button
                      type="button"
                      disabled={workerSyncing || !resy.authToken}
                      onClick={syncWorker}
                      className="w-full py-2.5 bg-charcoal text-white rounded-xl text-sm font-medium hover:bg-charcoal/90 transition-colors disabled:opacity-50"
                    >
                      {workerSyncing
                        ? "Syncing…"
                        : settings.workerRestaurantIds.length === 0
                          ? "Sync (turns the Worker off for all restaurants)"
                          : `Sync ${settings.workerRestaurantIds.length} restaurant${settings.workerRestaurantIds.length !== 1 ? "s" : ""}, your windows and Resy login`}
                    </button>
                    {!resy.authToken && <p className="text-xs text-amber-800">Connect your Resy account first.</p>}
                    <p className="text-xs text-stone-600">Changes to restaurants, days, time windows or party size take effect on the Worker only after you sync again.</p>

                    {workerResult && (
                      <div role={workerResult.ok ? "status" : "alert"} className={`p-2 rounded-lg text-xs ${workerResult.ok ? "bg-emerald-50 text-emerald-800" : "bg-red-50 text-red-700"}`}>
                        <p>{workerResult.text}</p>
                        {workerResult.notes && workerResult.notes.length > 0 && (
                          <ul className="mt-1 list-disc list-inside">
                            {workerResult.notes.map((n) => <li key={n}>{n}</li>)}
                          </ul>
                        )}
                        {workerResult.rejected && workerResult.rejected.length > 0 && (
                          <ul className="mt-1 list-disc list-inside">
                            {workerResult.rejected.map((r) => <li key={r.name}>Not synced — {r.name}: {r.reason}</li>)}
                          </ul>
                        )}
                      </div>
                    )}

                    {workerStatus?.recentLog && workerStatus.recentLog.length > 0 && (
                      <div>
                        <p className="text-xs font-medium text-stone-700 mb-1">Recent Worker activity</p>
                        <ul className="space-y-1 max-h-40 overflow-y-auto text-xs text-stone-700">
                          {workerStatus.recentLog.map((e, i) => (
                            <li key={`${e.ts}-${i}`} className="bg-stone-50 rounded px-2 py-1">
                              <span className="text-stone-500">{new Date(e.ts).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</span>{" "}
                              <strong>{e.type === "booked" ? "Booked" : e.type === "uncertain" ? "Check Resy" : e.type === "skipped" ? "Skipped" : "No booking"}</strong>{" "}
                              {e.restaurantName} {e.date}{e.time ? ` ${e.time}` : ""}{e.reason ? ` — ${e.reason}` : ""}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </section>
        </div>
      </div>
    </>
  );
}
