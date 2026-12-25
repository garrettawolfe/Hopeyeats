"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiFetch } from "@/lib/clientApi";
import type { AppSettings } from "@/lib/settings";
import { diffWatchSettings, sameWatchSettings, type WatchSettings } from "@/lib/watchSettings";

interface PlatformStatus {
  watching: number;
  checked: number;
  lastOkAt: number | null;
}

export interface BackgroundAlertStatus extends Partial<WatchSettings> {
  available?: boolean;
  enabled: boolean;
  quiet?: boolean;
  resy?: PlatformStatus & { pausedUntil: number | null };
  sevenrooms?: PlatformStatus;
  unsupported?: string[];
  error?: string;
}

export interface BackgroundAlerts {
  status: BackgroundAlertStatus | null;
  busy: boolean;
  message: { ok: boolean; text: string } | null;
  /** alerts were set up with other preferences than this device shows */
  differs: boolean;
  refresh: () => void;
  /** Turn on, or replace what is saved, with this device's settings. */
  turnOn: () => Promise<void>;
  turnOff: () => Promise<void>;
  sendTest: () => Promise<void>;
}

const SAVE_DELAY_MS = 1500;

/**
 * Background alerts live on the server; this keeps them in step with the
 * settings on this device. The server is the source of truth: opening the app
 * writes nothing, and a change here saves only the thing that changed.
 */
export function useBackgroundAlerts(
  settings: AppSettings | null,
  monitoredIds: Set<string>,
  updateSettings: (patch: Partial<AppSettings>) => void,
): BackgroundAlerts {
  const [status, setStatus] = useState<BackgroundAlertStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<BackgroundAlerts["message"]>(null);

  const mine = useMemo<WatchSettings | null>(() => settings && {
    topic: settings.ntfyTopic,
    restaurantIds: Array.from(monitoredIds).sort(),
    partySize: settings.partySize,
    filters: { preferredDays: settings.preferredDays, dayTimeWindows: settings.dayTimeWindows, blackoutDates: settings.blackoutDates },
  }, [settings, monitoredIds]);
  const ntfyOnRef = useRef(false);
  ntfyOnRef.current = settings?.ntfyEnabled === true;
  const [savesDone, setSavesDone] = useState(0);
  const mineRef = useRef(mine);
  mineRef.current = mine;
  /** what this device last had in step with the server; null = take the next value as the starting point */
  const synced = useRef<WatchSettings | null>(null);

  const call = useCallback(async (method: string, body?: unknown): Promise<BackgroundAlertStatus> => {
    try {
      const res = await apiFetch("/api/watch", { method, ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}) });
      const data = await res.json().catch(() => ({}));
      return res.ok ? data : { ...data, error: data.error ?? `Request failed (HTTP ${res.status}).` };
    } catch {
      return { enabled: false, error: "Could not reach the server." };
    }
  }, []);

  const refresh = useCallback(() => {
    call("GET").then((s) => {
      if (s.error && s.available !== false) return;
      const now = mineRef.current;
      const nothingUnsaved = !synced.current || !now || sameWatchSettings(synced.current, now);
      if (s.enabled && s.topic && now && (s.topic !== now.topic || !ntfyOnRef.current) && nothingUnsaved) {
        // Set up elsewhere: use the topic the phone is already subscribed to, and keep the off switch visible.
        synced.current = null;
        updateSettings({ ntfyEnabled: true, ntfyTopic: s.topic });
      }
      setStatus(s);
    });
  }, [call, updateSettings]);

  const ready = settings !== null;
  useEffect(() => { if (ready) refresh(); }, [ready, refresh]);

  const enabled = status?.enabled === true;
  useEffect(() => {
    if (!mine) return;
    if (synced.current === null || !enabled) {
      synced.current = mine;
      return;
    }
    const change = diffWatchSettings(synced.current, mine);
    if (!change) return;
    const timer = setTimeout(async () => {
      const result = await call("PATCH", change);
      if (result.error) return setMessage({ ok: false, text: `Background alerts still use your previous settings: ${result.error}` });
      synced.current = mine;
      setMessage(null);
      setStatus(result);
      setSavesDone((n) => n + 1); // compare again: something may have changed while this was saving
    }, SAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [mine, enabled, call, savesDone]);

  const act = async (method: string, okText: string, body?: unknown) => {
    setBusy(true);
    setMessage(null);
    const result = await call(method, body);
    setBusy(false);
    if (result.error) return setMessage({ ok: false, text: result.error });
    if (method === "PUT") synced.current = mine;
    if (method !== "POST") setStatus(result);
    setMessage({ ok: true, text: okText });
  };

  return {
    status, busy, message, refresh,
    differs: Boolean(enabled && mine && status?.filters && !sameWatchSettings(mine, status as WatchSettings)),
    turnOn: () => act("PUT", "On. You can close this page.", mine),
    turnOff: () => act("DELETE", "Off."),
    sendTest: () => act("POST", "Sent. It should reach your phone within a few seconds.", { topic: settings?.ntfyTopic }),
  };
}
