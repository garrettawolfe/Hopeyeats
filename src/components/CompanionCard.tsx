"use client";

import { useState } from "react";
import { COMPANION_QUIET_MS, type Companion } from "@/lib/useCompanion";

const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/** Pairing and status of the Chrome extension that checks OpenTable and DoorDash. */
export default function CompanionCard({ companion, alertsOn }: { companion: Companion; alertsOn: boolean }) {
  const { status, pair, unpair } = companion;
  const [key, setKey] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!status) return null;

  const now = Date.now();
  const working = status.paired && status.lastSeenAt && now - status.lastSeenAt < COMPANION_QUIET_MS;
  const resting = (["opentable", "doordash"] as const).filter((p) => (status.pausedUntil?.[p] ?? 0) > now);
  const line = !status.available
    ? "Needs storage, which is not set up on this server."
    : !status.paired
      ? "Not set up."
      : working
        ? `Working. Last heard from at ${clock(status.lastSeenAt!)}.`
        : status.lastSeenAt
          ? `Quiet since ${clock(status.lastSeenAt)}. Is Chrome open, and the computer awake?`
          : "Paired, waiting for the extension to check in.";

  const create = async () => {
    setBusy(true);
    const r = await pair();
    setKey(r.key ?? null);
    setMessage(r.error ?? null);
    setBusy(false);
  };

  return (
    <div className="mb-3 p-3 bg-stone-50 rounded-xl text-xs text-stone-700 space-y-2 leading-relaxed">
      <p className="text-sm font-medium text-charcoal">Chrome companion</p>
      <p>
        OpenTable and DoorDash refuse this server, so a Chrome extension checks them from your own computer. It sends a push when a table opens and
        opens the page with your date and party filled in. You pick the time and finish the booking. It works only while Chrome is open and the computer is awake.
      </p>
      <p role="status"><strong>Status:</strong> {line}</p>
      {resting.map((p) => (
        <p key={p} className="text-amber-800">
          {p === "opentable" ? "OpenTable" : "DoorDash"} asked if a human was there, so checking it is on hold until {clock(status.pausedUntil![p]!)}.
        </p>
      ))}
      {!alertsOn && <p className="text-amber-800">Turn on &quot;Alerts with this page closed&quot; under Notifications first. The companion uses those restaurants, days and hours.</p>}
      {status.available && (
        <details open={key !== null || undefined}>
          <summary className="cursor-pointer py-1 underline">{status.paired ? "Set up again" : "Set it up"}</summary>
          <ol className="list-decimal list-inside space-y-1 mt-1">
            <li>In Chrome, open <code>chrome://extensions</code> and turn on Developer mode.</li>
            <li>Choose &quot;Load unpacked&quot; and pick the <code>extension</code> folder of this project.</li>
            <li>
              <button type="button" onClick={create} disabled={busy} className="px-3 py-1.5 bg-white border border-stone-300 rounded-lg font-medium disabled:opacity-50">
                Create a pairing key
              </button>
              {status.paired && " (replaces the old key)"} and paste it into the page the extension opens.
            </li>
          </ol>
          {key && (
            <div className="mt-2">
              <input readOnly aria-label="Pairing key" value={key} onFocus={(e) => e.currentTarget.select()} className="w-full p-2 border border-stone-300 rounded-lg bg-white font-mono text-[11px]" />
              <button
                type="button"
                onClick={() => navigator.clipboard?.writeText(key).then(() => setMessage("Copied.")).catch(() => setMessage("Could not copy. Select the key and copy it."))}
                className="mt-1 px-3 py-1.5 bg-white border border-stone-300 rounded-lg font-medium"
              >
                Copy key
              </button>
              <p className="mt-1">Shown once. It only lets the extension report tables.</p>
            </div>
          )}
        </details>
      )}
      {message && <p role="status">{message}</p>}
      {status.paired && <button type="button" onClick={() => { setKey(null); setMessage(null); void unpair(); }} className="underline py-1">Disconnect the companion</button>}
    </div>
  );
}
