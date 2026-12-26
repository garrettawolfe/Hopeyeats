"use client";

import { useCallback, useEffect, useState } from "react";
import { apiFetch } from "@/lib/clientApi";

export interface CompanionResult {
  platform: "opentable" | "doordash";
  checkedAt: number | null;
  problem?: string;
  slots: Array<{ date: string; time: string; seenAt: number }>;
}
export interface CompanionStatus {
  available: boolean;
  paired: boolean;
  lastSeenAt?: number | null;
  pausedUntil?: Partial<Record<"opentable" | "doordash", number>>;
  results?: Record<string, CompanionResult>;
}

/** What the Chrome companion has seen on OpenTable and DoorDash. */
export function useCompanion() {
  const [status, setStatus] = useState<CompanionStatus | null>(null);
  const refresh = useCallback(async () => {
    try {
      const res = await apiFetch("/api/companion");
      if (res.ok) setStatus((await res.json()) as CompanionStatus);
    } catch {
      /* keep what was shown */
    }
  }, []);
  useEffect(() => {
    void refresh();
    const t = setInterval(() => { if (document.visibilityState === "visible") void refresh(); }, 60_000);
    return () => clearInterval(t);
  }, [refresh]);

  const pair = async (): Promise<{ key?: string; error?: string }> => {
    try {
      const res = await apiFetch("/api/companion", { method: "PUT" });
      const data = (await res.json()) as { key?: string; error?: string };
      void refresh();
      return res.ok && data.key ? { key: data.key } : { error: data.error ?? "Could not create a key." };
    } catch {
      return { error: "Network error." };
    }
  };
  const unpair = async () => {
    await apiFetch("/api/companion", { method: "DELETE" }).catch(() => {});
    await refresh();
  };
  return { status, pair, unpair };
}
export type Companion = ReturnType<typeof useCompanion>;

/** The extension checks in with every page it opens, so silence this long means it is not running. */
export const COMPANION_QUIET_MS = 20 * 60_000;
