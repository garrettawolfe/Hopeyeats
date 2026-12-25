"use client";

import { createContext, useCallback, useContext, useEffect, useState } from "react";
import LoginPage from "@/components/LoginPage";
import { SIGNED_OUT_EVENT } from "@/lib/clientApi";
import { addProfile, getProfiles, setActiveProfile } from "@/lib/settings";

interface SessionContextValue {
  user: string;
  signOut: () => Promise<void>;
}

const SessionContext = createContext<SessionContextValue | null>(null);

/** The signed-in user. Only usable below <AuthGate>. */
export function useSession(): SessionContextValue {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error("useSession must be used inside <AuthGate>");
  return ctx;
}

type GateState =
  | { phase: "loading" }
  | { phase: "signed-out"; serverError?: string }
  | { phase: "signed-in"; user: string };

/**
 * Renders children only for a signed-in session (checked with the server, not
 * with anything stored in the browser). Otherwise shows the login form.
 */
export default function AuthGate({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<GateState>({ phase: "loading" });

  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/api/session", { credentials: "same-origin", cache: "no-store" });
      const data = (await res.json()) as { authenticated?: boolean; configured?: boolean; user?: string; error?: string };
      if (data.authenticated && data.user) setState({ phase: "signed-in", user: data.user });
      else setState({ phase: "signed-out", serverError: data.configured === false ? data.error : undefined });
    } catch {
      setState({ phase: "signed-out", serverError: "Could not reach the server. Check your connection and reload." });
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useEffect(() => {
    const onSignedOut = () => refresh();
    window.addEventListener(SIGNED_OUT_EVENT, onSignedOut);
    return () => window.removeEventListener(SIGNED_OUT_EVENT, onSignedOut);
  }, [refresh]);

  const signOut = useCallback(async () => {
    try {
      await fetch("/api/session", { method: "DELETE", credentials: "same-origin" });
    } catch {
      /* the cookie expires on its own */
    }
    setState({ phase: "signed-out" });
  }, []);

  if (state.phase === "loading") {
    return (
      <div className="min-h-screen bg-cream flex items-center justify-center" role="status" aria-live="polite">
        <p className="text-sm text-stone-500">Loading…</p>
      </div>
    );
  }

  if (state.phase === "signed-out") {
    return (
      <LoginPage
        serverError={state.serverError}
        onLogin={(user) => {
          // Each name gets its own settings profile in this browser.
          if (!getProfiles().includes(user)) addProfile(user);
          setActiveProfile(user);
          setState({ phase: "signed-in", user });
        }}
      />
    );
  }

  return <SessionContext.Provider value={{ user: state.user, signOut }}>{children}</SessionContext.Provider>;
}
