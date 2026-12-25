"use client";

import type { ReactNode } from "react";
import type { BackgroundAlerts } from "@/lib/useBackgroundAlerts";

const DAY_ORDER = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const dayNames = (days: string[]) =>
  days.length === 0 ? "any day" : DAY_ORDER.filter((d) => days.includes(d)).map((d) => d[0].toUpperCase() + d.slice(1, 3)).join(", ");
const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/** The "with this page closed" part of the ntfy settings, with an honest status. */
interface Props {
  alerts: BackgroundAlerts;
  topicReady: boolean;
  toggle: ReactNode;
  /** the switch for server-side booking */
  bookingToggle: ReactNode;
  resyConnected: boolean;
  /** how many restaurants have auto-book switched on */
  autoBookCount: number;
}

export default function BackgroundAlertsCard({ alerts, topicReady, toggle, bookingToggle, resyConnected, autoBookCount }: Props) {
  const { status, message, busy } = alerts;
  const on = status?.enabled === true;
  return (
    <div className="pt-3 border-t border-stone-200 space-y-2">
      <div className="flex items-center justify-between gap-3">
        <div>
          <p className="text-sm font-medium text-charcoal">Alerts with this page closed</p>
          <p className="text-xs text-stone-600">The server keeps watching the restaurants you monitor, using your party size, days and times, and tells your phone when a table opens.</p>
        </div>
        {toggle}
      </div>
      {status?.available === false && <p className="text-xs text-amber-800">{status.error}</p>}
      {on && (
        <ul className="text-xs text-stone-700 space-y-1" aria-label="Background alert status">
          <li><strong>Watching for:</strong> party of {status.partySize}, {dayNames(status.filters?.preferredDays ?? [])}, {status.restaurantIds?.length ?? 0} restaurants.</li>
          {status.quiet && <li>Resting until 7 AM New York time.</li>}
          {status.resy && status.resy.watching > 0 && (
            <li>
              <strong>Resy:</strong> {status.resy.checked} of {status.resy.watching} checked{status.resy.lastOkAt ? `, last at ${clock(status.resy.lastOkAt)}` : " so far"}.
              {status.resy.pausedUntil && <span className="text-amber-800"> Resy is refusing this server; trying again around {clock(status.resy.pausedUntil)}.</span>}
            </li>
          )}
          {status.sevenrooms && status.sevenrooms.watching > 0 && (
            <li><strong>SevenRooms / DoorDash:</strong> {status.sevenrooms.checked} of {status.sevenrooms.watching} checked{status.sevenrooms.lastOkAt ? `, last at ${clock(status.sevenrooms.lastOkAt)}` : " so far"}.</li>
          )}
          {status.unsupported && status.unsupported.length > 0 && (
            <li><strong>Not covered</strong> (set an alert in the OpenTable app instead): {status.unsupported.join(", ")}.</li>
          )}
          <li>The first look at each restaurant sets a baseline, so only tables that open after that are sent.</li>
        </ul>
      )}
      {on && alerts.differs && (
        <div className="text-xs text-amber-900 bg-amber-50 border border-amber-200 rounded-lg p-2 space-y-2">
          <p>These alerts were set up with different preferences than this device shows.</p>
          <button type="button" onClick={alerts.turnOn} disabled={busy} className="px-3 py-2 bg-white border border-amber-300 rounded-lg font-medium disabled:opacity-50">
            Use this device&apos;s settings
          </button>
        </div>
      )}
      {on && (
        <div className="pt-3 border-t border-stone-200 space-y-1.5">
          <div className="flex items-center justify-between gap-3">
            <div>
              <p className="text-sm font-medium text-charcoal">Book for me with this page closed</p>
              <p className="text-xs text-stone-600">
                For restaurants with auto-book (the lightning bolt) on, the server books the first table for {status.partySize} inside your days and hours, then tells your phone.
                One booking per restaurant. Your Resy login is kept on the server, encrypted.
              </p>
            </div>
            {bookingToggle}
          </div>
          {alerts.bookingOn ? (
            <p className="text-xs text-stone-700">
              {autoBookCount > 0
                ? `Ready to book ${autoBookCount} restaurant${autoBookCount === 1 ? "" : "s"}, checked ${autoBookCount <= 3 ? "about every 90 seconds" : "every few minutes"}.`
                : "No restaurant has auto-book on yet. Tap the lightning bolt on a restaurant's card."}
            </p>
          ) : (
            !resyConnected && <p className="text-xs text-amber-800">Connect your Resy account at the top of Settings first.</p>
          )}
        </div>
      )}
      <button type="button" onClick={alerts.sendTest} disabled={busy || !topicReady} className="px-3 py-2 bg-white border border-stone-300 rounded-lg text-xs font-medium text-charcoal disabled:opacity-50">
        Send a test alert
      </button>
      {message && <p role="status" className={`text-xs ${message.ok ? "text-emerald-800" : "text-red-700"}`}>{message.text}</p>}
    </div>
  );
}
