"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { patchWatchNow } from "@/lib/watchClient";
import { apiFetch } from "@/lib/clientApi";
import { loadSettings, saveSettings } from "@/lib/settings";

export interface ResyAccount {
  firstName?: string;
  lastName?: string;
  hasPaymentMethod?: boolean;
}

export type ResyAuthState =
  | { status: "checking"; authToken?: string }
  /** no token saved */
  | { status: "disconnected" }
  /** token validated with Resy */
  | { status: "connected"; authToken: string; account: ResyAccount }
  /** token saved but Resy could not be asked right now — it is still used */
  | { status: "unverified"; authToken: string; reason: string }
  /** Resy said the saved token is expired or wrong */
  | { status: "invalid"; reason: string };

export interface UseResyAuth {
  state: ResyAuthState;
  /** token to send with requests, when there is a usable one */
  authToken: string | undefined;
  isConnected: boolean;
  connectWithToken: (token: string) => Promise<true | string>;
  connectWithPassword: (email: string, password: string) => Promise<true | string>;
  disconnect: () => void;
}

interface AuthResponse {
  authenticated?: boolean;
  invalid?: boolean;
  error?: string;
  authToken?: string;
  firstName?: string;
  lastName?: string;
  hasPaymentMethod?: boolean;
}

/**
 * The profile's Resy connection. The token lives in this browser's settings;
 * a failed check that is not an explicit "invalid" from Resy never erases it.
 */
export function useResyAuth(profile: string | null, onChange?: () => void): UseResyAuth {
  const [state, setState] = useState<ResyAuthState>({ status: "checking" });
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const storeToken = useCallback((token: string) => {
    const name = profile ?? undefined;
    saveSettings({ ...loadSettings(name), resyAuthToken: token }, name);
    onChangeRef.current?.();
  }, [profile]);

  const validate = useCallback(async (token: string): Promise<ResyAuthState> => {
    try {
      const res = await apiFetch("/api/resy-auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ authToken: token }),
      });
      const data = (await res.json().catch(() => ({}))) as AuthResponse;
      if (res.ok && data.authenticated) {
        return { status: "connected", authToken: token, account: { firstName: data.firstName, lastName: data.lastName, hasPaymentMethod: data.hasPaymentMethod } };
      }
      if (res.status === 401 && data.invalid) return { status: "invalid", reason: data.error ?? "Resy rejected the saved login" };
      return { status: "unverified", authToken: token, reason: data.error ?? "Could not verify with Resy" };
    } catch {
      return { status: "unverified", authToken: token, reason: "Network error while checking Resy" };
    }
  }, []);

  useEffect(() => {
    if (profile === null) return;
    const token = loadSettings(profile).resyAuthToken;
    if (!token) {
      setState({ status: "disconnected" });
      return;
    }
    setState({ status: "checking", authToken: token });
    let cancelled = false;
    validate(token).then((next) => {
      if (!cancelled) setState(next);
    });
    return () => {
      cancelled = true;
    };
  }, [profile, validate]);

  const connectWithToken = useCallback(async (raw: string): Promise<true | string> => {
    const token = raw.trim();
    if (!token) return "Paste your Resy auth token first.";
    const next = await validate(token);
    if (next.status === "connected") {
      storeToken(token);
      setState(next);
      return true;
    }
    return next.status === "invalid" || next.status === "unverified" ? next.reason : "Could not connect";
  }, [storeToken, validate]);

  const connectWithPassword = useCallback(async (email: string, password: string): Promise<true | string> => {
    try {
      const res = await apiFetch("/api/resy-auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
      const data = (await res.json().catch(() => ({}))) as AuthResponse;
      if (res.ok && data.authenticated && data.authToken) {
        storeToken(data.authToken);
        setState({ status: "connected", authToken: data.authToken, account: { firstName: data.firstName, lastName: data.lastName, hasPaymentMethod: data.hasPaymentMethod } });
        return true;
      }
      return data.error ?? "Login failed";
    } catch {
      return "Network error";
    }
  }, [storeToken]);

  const disconnect = useCallback(() => {
    // The server may hold this login for booking with the page closed: disconnecting ends that too.
    void patchWatchNow({ stopBooking: true }).then((r) => {
      if (r.error) window.alert(`Resy is disconnected here, but the server could NOT be told to stop booking for you: ${r.error}\n\nOpen Settings and switch off "Book for me with this page closed".`);
    });
    storeToken("");
    setState({ status: "disconnected" });
  }, [storeToken]);

  const authToken = state.status === "connected" || state.status === "unverified" ? state.authToken : state.status === "checking" ? state.authToken : undefined;
  return {
    state,
    authToken,
    isConnected: state.status === "connected" || state.status === "unverified",
    connectWithToken,
    connectWithPassword,
    disconnect,
  };
}
