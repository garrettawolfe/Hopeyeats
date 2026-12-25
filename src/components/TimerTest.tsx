"use client";

import { useEffect, useRef, useState } from "react";
import { apiFetch } from "@/lib/clientApi";

/** How early a real snipe is called before its drop, so a late call up to this is harmless. */
const LEAD_SECONDS = 45;
const GIVE_UP_AFTER_MS = 90_000;

/** "Test the timer": shows whether scheduled snipes will really be started on time. */
export default function TimerTest() {
  const [state, setState] = useState<{ kind: "idle" | "waiting" | "good" | "bad"; text?: string }>({ kind: "idle" });
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const run = async () => {
    setState({ kind: "waiting", text: "Waiting for the call, about 20 seconds…" });
    try {
      const res = await apiFetch("/api/timer-test", { method: "POST" });
      const started = (await res.json().catch(() => ({}))) as { id?: string; error?: string };
      if (!res.ok || !started.id) return setState({ kind: "bad", text: started.error ?? `Failed (HTTP ${res.status}).` });
      const giveUp = Date.now() + GIVE_UP_AFTER_MS;
      while (alive.current && Date.now() < giveUp) {
        await new Promise((r) => setTimeout(r, 2000));
        const now = (await (await apiFetch(`/api/timer-test?id=${encodeURIComponent(started.id)}`)).json().catch(() => ({}))) as { arrived?: boolean; lateMs?: number };
        if (!now.arrived) continue;
        const late = Math.max(0, (now.lateMs ?? 0) / 1000);
        return setState(late < LEAD_SECONDS
          ? { kind: "good", text: `The timer works: the call arrived ${late.toFixed(1)} s after it was due. Snipes are called ${LEAD_SECONDS} s early, so that is in time.` }
          : { kind: "bad", text: `The call arrived ${Math.round(late)} s late. That is too late for a drop.` });
      }
      if (alive.current) setState({ kind: "bad", text: "The call never arrived, so snipes would not start. Do not rely on them until this works." });
    } catch {
      setState({ kind: "bad", text: "Network error. Try again." });
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
      <button type="button" onClick={run} disabled={state.kind === "waiting"} className="px-3 py-2 bg-white border border-stone-300 rounded-lg text-xs font-medium text-charcoal disabled:opacity-50">
        Test the timer
      </button>
      <p role="status" className={`text-xs ${state.kind === "good" ? "text-emerald-800" : state.kind === "bad" ? "text-red-700" : "text-stone-600"}`}>
        {state.text ?? "Checks that scheduled snipes will really start. Books nothing."}
      </p>
    </div>
  );
}
