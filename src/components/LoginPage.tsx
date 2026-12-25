"use client";

import { useState } from "react";

interface Props {
  onLogin: (username: string) => void;
  /** Set when the server cannot accept logins at all (e.g. APP_PASSWORD missing). */
  serverError?: string;
}

export default function LoginPage({ onLogin, serverError }: Props) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const name = username.trim();
    if (!name) {
      setError("Please enter your first name.");
      return;
    }
    if (!password) {
      setError("Please enter the password.");
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch("/api/session", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, password }),
      });
      const data = (await res.json().catch(() => ({}))) as { authenticated?: boolean; user?: string; error?: string };
      if (res.ok && data.authenticated && data.user) {
        onLogin(data.user);
      } else {
        setError(data.error ?? "Sign-in failed. Please try again.");
      }
    } catch {
      setError("Could not reach the server. Check your connection.");
    } finally {
      setSubmitting(false);
    }
  };

  const message = error ?? serverError ?? null;

  return (
    <main className="min-h-screen bg-cream flex items-center justify-center p-4">
      <div className="w-full max-w-sm">
        <div className="text-center mb-8">
          <h1 className="font-serif text-4xl text-charcoal tracking-tight">WolfePack Eats</h1>
          <p className="text-stone-500 text-sm mt-1">Restaurant Reservation Monitor</p>
        </div>

        <form
          onSubmit={handleSubmit}
          noValidate
          className="bg-white rounded-2xl shadow-lg border border-stone-200 p-6 space-y-5"
        >
          <div>
            <label htmlFor="username" className="text-xs font-semibold text-charcoal uppercase tracking-wider block mb-2">
              First Name
            </label>
            <input
              id="username"
              name="username"
              type="text"
              autoComplete="username"
              autoCapitalize="words"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="Enter your first name"
              className="w-full px-4 py-3 border border-stone-300 rounded-xl text-base sm:text-sm text-charcoal placeholder:text-stone-400 focus:outline-none focus:ring-2 focus:ring-gold/60 focus:border-gold/40"
            />
          </div>

          <div>
            <label htmlFor="password" className="text-xs font-semibold text-charcoal uppercase tracking-wider block mb-2">
              Password
            </label>
            <input
              id="password"
              name="password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Enter password"
              aria-describedby={message ? "login-error" : undefined}
              className="w-full px-4 py-3 border border-stone-300 rounded-xl text-base sm:text-sm text-charcoal placeholder:text-stone-400 focus:outline-none focus:ring-2 focus:ring-gold/60 focus:border-gold/40"
            />
          </div>

          {message && (
            <p id="login-error" role="alert" className="text-sm text-red-600 text-center">
              {message}
            </p>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="w-full py-3 bg-charcoal text-white rounded-xl text-sm font-semibold hover:bg-charcoal/90 transition-colors disabled:opacity-60 focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-charcoal"
          >
            {submitting ? "Signing in…" : "Sign In"}
          </button>

          <p className="text-xs text-stone-500 text-center leading-relaxed">
            Your name picks your settings profile on this device. Connect your Resy account after signing in via Settings.
          </p>
        </form>
      </div>
    </main>
  );
}
