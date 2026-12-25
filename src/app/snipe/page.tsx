"use client";

import { useCallback, useEffect, useState } from "react";
import { restaurants } from "@/data/restaurants";
import AppShell from "@/components/AppShell";
import AuthGate, { useSession } from "@/components/AuthGate";
import LogPanel, { type LogEntry } from "@/components/LogPanel";
import ResyConnectCard from "@/components/ResyConnectCard";
import SnipePanel from "@/components/SnipePanel";
import type { LogLevel } from "@/lib/logger";
import { loadSettings, type AppSettings } from "@/lib/settings";
import { useResyAuth } from "@/lib/useResyAuth";

const resyRestaurants = restaurants.filter(
  (r) => r.resyVenueId && (r.reservationMethod === "resy" || r.reservationMethod === "both"),
);

export default function SnipePage() {
  return (
    <AuthGate>
      <SnipeInner />
    </AuthGate>
  );
}

function SnipeInner() {
  const { user } = useSession();
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [logs, setLogs] = useState<LogEntry[]>([]);

  const reload = useCallback(() => setSettings(loadSettings(user)), [user]);
  useEffect(() => { reload(); }, [reload]);
  const resy = useResyAuth(settings ? user : null, reload);

  const addLog = useCallback((level: LogLevel, msg: string) => {
    const ts = new Date().toLocaleTimeString("en-US", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
    setLogs((prev) => [...prev.slice(-199), { ts, level: level as LogEntry["level"], msg }]);
  }, []);

  return (
    <AppShell subtitle="Snipe" maxWidth="max-w-3xl">
      <main className="max-w-3xl mx-auto px-3 sm:px-6 py-4 sm:py-6">
        <h1 className="sr-only">Schedule a snipe</h1>
        {!resy.isConnected && resy.state.status !== "checking" && (
          <section aria-label="Connect Resy" className="mb-4 p-4 bg-amber-50 border border-amber-200 rounded-2xl">
            <p className="text-sm font-medium text-amber-900 mb-3">Connect your Resy account to schedule a snipe.</p>
            <ResyConnectCard resy={resy} />
          </section>
        )}
        {settings && (
          <SnipePanel
            restaurants={resyRestaurants}
            isAuthenticated={resy.isConnected}
            authToken={resy.authToken}
            partySize={settings.partySize}
            dayTimeWindows={settings.dayTimeWindows}
            ntfyTopic={settings.ntfyEnabled && settings.ntfyTopic ? settings.ntfyTopic : undefined}
            onLog={addLog}
          />
        )}
        <div className="mt-4">
          <LogPanel entries={logs} title="Activity" defaultOpen={logs.length > 0} />
        </div>
      </main>
    </AppShell>
  );
}
