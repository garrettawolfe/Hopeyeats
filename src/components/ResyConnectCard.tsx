"use client";

import { useId, useState } from "react";
import type { UseResyAuth } from "@/lib/useResyAuth";

interface Props {
  resy: UseResyAuth;
  /** extra controls shown when connected (e.g. cookie sync) */
  connectedExtras?: React.ReactNode;
}

/**
 * Connect / disconnect the Resy account. Used in Settings and inline on the
 * Snipe and Notify pages. Passwords typed here are sent once and never stored.
 */
export default function ResyConnectCard({ resy, connectedExtras }: Props) {
  const [mode, setMode] = useState<"token" | "password">("token");
  const [token, setToken] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tokenId = useId();
  const emailId = useId();
  const passwordId = useId();

  const { state } = resy;

  if (state.status === "checking") {
    return <p className="text-sm text-stone-500" role="status">Checking your Resy connection…</p>;
  }

  if (state.status === "connected" || state.status === "unverified") {
    const name = state.status === "connected" ? [state.account.firstName, state.account.lastName].filter(Boolean).join(" ") : "";
    return (
      <div className={`rounded-xl border p-3 ${state.status === "connected" ? "bg-emerald-50 border-emerald-200" : "bg-amber-50 border-amber-200"}`}>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className={`text-sm font-medium ${state.status === "connected" ? "text-emerald-900" : "text-amber-900"}`}>
              {state.status === "connected" ? `Connected${name ? ` — ${name}` : ""}` : "Saved login not verified"}
            </p>
            {state.status === "unverified" && (
              <p className="text-xs text-amber-800 mt-0.5">{state.reason}. The saved login will still be used.</p>
            )}
            {state.status === "connected" && state.account.hasPaymentMethod === false && (
              <p className="text-xs text-amber-800 mt-0.5">No payment method on this Resy account — booking will fail until you add one on resy.com.</p>
            )}
            {connectedExtras}
          </div>
          <button
            type="button"
            onClick={resy.disconnect}
            className="text-xs text-stone-600 hover:text-red-600 underline shrink-0 py-1"
          >
            Disconnect
          </button>
        </div>
      </div>
    );
  }

  const submitToken = async () => {
    setBusy(true);
    setError(null);
    const result = await resy.connectWithToken(token);
    if (result !== true) setError(result);
    else setToken("");
    setBusy(false);
  };

  const submitPassword = async () => {
    setBusy(true);
    setError(null);
    const result = await resy.connectWithPassword(email, password);
    setPassword("");
    if (result !== true) setError(result);
    setBusy(false);
  };

  return (
    <div className="space-y-3">
      {state.status === "invalid" && (
        <p role="alert" className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
          {state.reason}. Connect again below.
        </p>
      )}
      <div className="flex gap-1 bg-stone-100 p-0.5 rounded-lg" role="tablist" aria-label="How to connect Resy">
        {(["token", "password"] as const).map((m) => (
          <button
            key={m}
            type="button"
            role="tab"
            aria-selected={mode === m}
            onClick={() => { setMode(m); setError(null); }}
            className={`flex-1 py-2 rounded-md text-xs font-medium transition-colors ${mode === m ? "bg-white text-charcoal shadow-sm" : "text-stone-600"}`}
          >
            {m === "token" ? "Auth token" : "Email / password"}
          </button>
        ))}
      </div>

      {mode === "token" ? (
        <>
          <label htmlFor={tokenId} className="text-xs text-stone-600 block">
            Resy auth token
          </label>
          <textarea
            id={tokenId}
            value={token}
            onChange={(e) => setToken(e.target.value)}
            rows={2}
            autoComplete="off"
            spellCheck={false}
            placeholder="Paste the x-resy-auth-token value"
            className="w-full px-3 py-2 border border-stone-300 rounded-xl font-mono text-xs resize-none focus:outline-none focus:ring-2 focus:ring-gold/60"
          />
          <button
            type="button"
            onClick={submitToken}
            disabled={busy || !token.trim()}
            className="w-full py-2.5 bg-charcoal text-white rounded-xl text-sm font-medium hover:bg-charcoal/90 transition-colors disabled:opacity-50"
          >
            {busy ? "Checking with Resy…" : "Connect"}
          </button>
          <p className="text-xs text-stone-500 leading-relaxed">
            On resy.com (signed in, desktop browser): open DevTools → Network, click any request to{" "}
            <code className="bg-stone-100 px-1 rounded">api.resy.com</code>, and copy the{" "}
            <code className="bg-stone-100 px-1 rounded">x-resy-auth-token</code> request header.
          </p>
        </>
      ) : (
        <>
          <label htmlFor={emailId} className="sr-only">Resy email</label>
          <input
            id={emailId}
            type="email"
            autoComplete="email"
            placeholder="Resy email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="w-full px-3 py-2.5 border border-stone-300 rounded-xl text-base sm:text-sm focus:outline-none focus:ring-2 focus:ring-gold/60"
          />
          <label htmlFor={passwordId} className="sr-only">Resy password</label>
          <input
            id={passwordId}
            type="password"
            autoComplete="off"
            placeholder="Resy password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && email && password) submitPassword(); }}
            className="w-full px-3 py-2.5 border border-stone-300 rounded-xl text-base sm:text-sm focus:outline-none focus:ring-2 focus:ring-gold/60"
          />
          <button
            type="button"
            onClick={submitPassword}
            disabled={busy || !email || !password}
            className="w-full py-2.5 bg-charcoal text-white rounded-xl text-sm font-medium hover:bg-charcoal/90 transition-colors disabled:opacity-50"
          >
            {busy ? "Logging in…" : "Log in to Resy"}
          </button>
          <p className="text-xs text-stone-500 leading-relaxed">
            Your password is sent to Resy once and is not saved. Resy often refuses logins from servers; if this fails, use the auth token method.
          </p>
        </>
      )}
      {error && <p role="alert" className="text-xs text-red-600">{error}</p>}
    </div>
  );
}
