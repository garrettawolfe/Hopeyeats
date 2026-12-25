"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AppSettings } from "@/lib/settings";
import { callWatch, onWatchProblem, patchWatchNow, saveChange, writeMark, writesPending, type BackgroundAlertStatus } from "@/lib/watchClient";
import { diffWatchSettings, sameWatchSettings, type WatchSettings } from "@/lib/watchSettings";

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
  /** The server books, even with no page open. While this is true no page books. */
  bookingOn: boolean;
  bookingIds: string[];
  /** Save this device's settings and let the server book `ids` inside them. */
  turnBookingOn: (resyToken: string, ids: string[]) => Promise<boolean>;
  turnBookingOff: () => Promise<void>;
  /** Add or remove restaurants right away. Resolves to an error to show, or null. */
  changeBooking: (ids: string[], on: boolean) => Promise<string | null>;
}

const SAVE_DELAY_MS = 1500;
const STATUS_RETRY_MS = 3000;

/**
 * Background alerts live on the server; this keeps them in step with the
 * settings on this device. The server is the source of truth: opening the app
 * writes nothing, and a change here saves only the thing that changed.
 */
export function useBackgroundAlerts(
  settings: AppSettings | null,
  monitoredIds: Set<string>,
  updateSettings: (patch: Partial<AppSettings>) => void,
  /** show a problem the person must know about, wherever they are on the page */
  onProblem: (text: string) => void,
): BackgroundAlerts {
  const [status, setStatus] = useState<BackgroundAlertStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<BackgroundAlerts["message"]>(null);

  useEffect(() => onWatchProblem(onProblem), [onProblem]);

  const mine = useMemo<WatchSettings | null>(() => settings && {
    topic: settings.ntfyTopic,
    restaurantIds: Array.from(monitoredIds).sort(),
    partySize: settings.partySize,
    filters: { preferredDays: settings.preferredDays, dayTimeWindows: settings.dayTimeWindows, blackoutDates: settings.blackoutDates },
  }, [settings, monitoredIds]);
  const ntfyOnRef = useRef(false);
  ntfyOnRef.current = settings?.ntfyEnabled === true;
  const mineRef = useRef(mine);
  mineRef.current = mine;
  /** the settings on this device that were last handed over for saving; null = take the next value as the starting point */
  const synced = useRef<WatchSettings | null>(null);

  const refresh = useCallback(() => {
    if (writesPending()) return;
    const asked = writeMark();
    callWatch("GET").then((s) => {
      if ((s.error && s.available !== false) || asked !== writeMark()) return;
      const now = mineRef.current;
      const nothingUnsaved = !synced.current || !now || sameWatchSettings(synced.current, now);
      if (s.enabled && s.topic && now && (s.topic !== now.topic || !ntfyOnRef.current) && nothingUnsaved) {
        // Set up elsewhere: use the topic the phone is already subscribed to, and keep the off switch visible.
        synced.current = null;
        updateSettings({ ntfyEnabled: true, ntfyTopic: s.topic });
      }
      setStatus(s);
    });
  }, [updateSettings]);

  const ready = settings !== null;
  const statusKnown = status !== null;
  useEffect(() => {
    if (!ready || statusKnown) return;
    refresh();
    // Keep asking until there is an answer: changes made meanwhile wait for it.
    const again = setInterval(refresh, STATUS_RETRY_MS);
    return () => clearInterval(again);
  }, [ready, statusKnown, refresh]);

  /** Sends a waiting settings change at once; null when nothing is waiting. */
  const flush = useRef<(() => void) | null>(null);
  const enabled = status?.enabled === true;
  useEffect(() => {
    flush.current = null;
    if (!mine) return;
    if (synced.current === null || (statusKnown && !enabled)) {
      synced.current = mine;
      return;
    }
    const change = diffWatchSettings(synced.current, mine);
    if (!change) return;
    const send = () => {
      clearTimeout(timer);
      if (flush.current !== send) return;
      flush.current = null;
      synced.current = mine;
      void saveChange(change).then((result) => { if (result && !result.error && !writesPending()) setStatus(result); });
    };
    flush.current = send;
    // Until we know whether alerts are on, hold the change (leaving the page still sends it; the server ignores it if they are off).
    const timer = statusKnown ? setTimeout(send, SAVE_DELAY_MS) : undefined;
    return () => clearTimeout(timer);
  }, [mine, enabled, statusKnown]);

  // Leaving (another tab of the app, another phone app, closing) must not lose
  // a change: the server may be booking with these settings.
  useEffect(() => {
    const now = () => flush.current?.();
    const hidden = () => { if (document.visibilityState === "hidden") now(); };
    window.addEventListener("pagehide", now);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("pagehide", now);
      document.removeEventListener("visibilitychange", hidden);
      now();
    };
  }, []);

  const act = async (method: "PUT" | "PATCH" | "DELETE" | "POST", okText: string, body?: unknown) => {
    flush.current?.();
    setBusy(true);
    setMessage(null);
    const result = await callWatch(method, body);
    setBusy(false);
    if (result.error) {
      setMessage({ ok: false, text: result.error });
      return false;
    }
    if (method === "PUT") synced.current = mine;
    if (method !== "POST") setStatus(result);
    setMessage({ ok: true, text: okText });
    return true;
  };

  const booking = enabled ? status?.booking ?? null : null;
  const changeBooking = async (ids: string[], on: boolean): Promise<string | null> => {
    flush.current?.();
    const edit = (list: string[]) => (on ? [...new Set([...list, ...ids])] : list.filter((id) => !ids.includes(id)));
    const undo = (list: string[]) => (on ? list.filter((id) => !ids.includes(id)) : [...new Set([...list, ...ids])]);
    const show = (change: (list: string[]) => string[]) =>
      setStatus((s) => (s?.booking ? { ...s, booking: { restaurantIds: change(s.booking.restaurantIds) } } : s));
    show(edit);
    // Switching off matters more than switching on, so it is tried harder.
    const result = on ? await callWatch("PATCH", { addBooking: ids }) : await patchWatchNow({ removeBooking: ids });
    if (result.error) {
      show(undo);
      return result.error;
    }
    if (!writesPending()) setStatus(result);
    return null;
  };

  return {
    status, busy, message, refresh,
    differs: Boolean(enabled && mine && status?.filters && !sameWatchSettings(mine, status as WatchSettings)),
    turnOn: async () => void (await act("PUT", "On. You can close this page.", mine)),
    turnOff: async () => void (await act("DELETE", "Off.")),
    bookingOn: booking !== null,
    bookingIds: booking?.restaurantIds ?? [],
    turnBookingOn: (resyToken, ids) =>
      act("PUT", "On. The server will book for you, even with this page closed.", { ...mine, booking: { authToken: resyToken, restaurantIds: ids } }),
    turnBookingOff: async () => void (await act("PATCH", "Off. Nothing will be booked.", { stopBooking: true })),
    changeBooking,
    sendTest: async () => void (await act("POST", "Sent. It should reach your phone within a few seconds.", { topic: settings?.ntfyTopic })),
  };
}
