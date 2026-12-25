"use client";

import { useState, useEffect } from "react";
import ResyCookieSync from "@/components/ResyCookieSync";
import { restaurants } from "@/data/restaurants";
export interface DayTimeWindow {
  start: string; // "18:30"
  end: string;   // "21:30"
}

export interface BlackoutDate {
  date: string; // YYYY-MM-DD
  note: string;
}

export interface AppSettings {
  // Resy credentials
  resyEmail: string;
  resyPassword: string;
  resyAuthToken: string;
  // Dining preferences
  partySize: number;
  preferredDays: string[];
  dayTimeWindows: Record<string, DayTimeWindow>;
  blackoutDates: BlackoutDate[];
  // Per-user persistent state
  autoBookIds: string[];
  monitoredIds: string[];
  // Notifications
  browserNotificationsEnabled: boolean;
  ntfyEnabled: boolean;
  ntfyTopic: string;
  webhookEnabled: boolean;
  webhookUrl: string;
  webhookType: "discord" | "slack" | "generic";
  // Guest info (for SevenRooms booking)
  guestFirstName: string;
  guestLastName: string;
  guestEmail: string;
  guestPhone: string;
}

export const DEFAULT_DAY_TIME_WINDOWS: Record<string, DayTimeWindow> = {
  wednesday: { start: "18:30", end: "20:30" },
  thursday: { start: "18:30", end: "21:30" },
  friday: { start: "19:30", end: "21:30" },
  saturday: { start: "19:30", end: "21:30" },
};

export const DEFAULT_BRUNCH_TIME_WINDOWS: Record<string, DayTimeWindow> = {
  saturday: { start: "12:00", end: "15:30" },
  sunday: { start: "12:00", end: "15:30" },
};

const DEFAULT_SETTINGS: AppSettings = {
  resyEmail: "",
  resyPassword: "",
  resyAuthToken: "",
  partySize: 4,
  preferredDays: ["thursday", "friday", "saturday"],
  dayTimeWindows: DEFAULT_DAY_TIME_WINDOWS,
  blackoutDates: [],
  autoBookIds: [],
  monitoredIds: [],
  browserNotificationsEnabled: true,
  ntfyEnabled: false,
  ntfyTopic: "",
  webhookEnabled: false,
  webhookUrl: "",
  webhookType: "discord",
  guestFirstName: "",
  guestLastName: "",
  guestEmail: "",
  guestPhone: "",
};

const DAYS = [
  { key: "monday", label: "Mon" },
  { key: "tuesday", label: "Tue" },
  { key: "wednesday", label: "Wed" },
  { key: "thursday", label: "Thu" },
  { key: "friday", label: "Fri" },
  { key: "saturday", label: "Sat" },
  { key: "sunday", label: "Sun" },
];

// --- Multi-user profile storage ---

const PROFILES_KEY = "wolfepack_profiles"; // string[] of profile names
const ACTIVE_PROFILE_KEY = "wolfepack_active_profile"; // current profile name

function profileStorageKey(name: string): string {
  return `wolfepack_profile_${name.toLowerCase().replace(/\s+/g, "_")}`;
}

export function getProfiles(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = localStorage.getItem(PROFILES_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

export function getActiveProfile(): string | null {
  if (typeof window === "undefined") return null;
  return localStorage.getItem(ACTIVE_PROFILE_KEY);
}

export function setActiveProfile(name: string): void {
  localStorage.setItem(ACTIVE_PROFILE_KEY, name);
}

export function addProfile(name: string): void {
  const profiles = getProfiles();
  if (!profiles.includes(name)) {
    profiles.push(name);
    localStorage.setItem(PROFILES_KEY, JSON.stringify(profiles));
  }
}

export function deleteProfile(name: string): void {
  const profiles = getProfiles().filter((p) => p !== name);
  localStorage.setItem(PROFILES_KEY, JSON.stringify(profiles));
  localStorage.removeItem(profileStorageKey(name));
  if (getActiveProfile() === name) {
    localStorage.removeItem(ACTIVE_PROFILE_KEY);
  }
}

export function loadSettings(profileName?: string): AppSettings {
  if (typeof window === "undefined") return DEFAULT_SETTINGS;
  const name = profileName ?? getActiveProfile();
  if (!name) return DEFAULT_SETTINGS;

  const stored = localStorage.getItem(profileStorageKey(name));
  if (stored) {
    try {
      return { ...DEFAULT_SETTINGS, ...JSON.parse(stored) };
    } catch {
      return DEFAULT_SETTINGS;
    }
  }
  return DEFAULT_SETTINGS;
}

export function saveSettings(s: AppSettings, profileName?: string): void {
  const name = profileName ?? getActiveProfile();
  if (!name) return;
  localStorage.setItem(profileStorageKey(name), JSON.stringify(s));
}

// --- Component ---

interface Props {
  open: boolean;
  onClose: () => void;
  settings: AppSettings;
  onSettingsChange: (s: AppSettings) => void;
  resyAuth: { authenticated: boolean; firstName?: string; lastName?: string; authToken?: string; paymentMethodId?: number | null } | null;
  onResyLogin: (email: string, password: string) => Promise<true | string>;
  onResyTokenAuth: (token: string) => Promise<true | string>;
  onResyLogout: () => void;
  activeProfile: string | null;
  profiles: string[];
  onSwitchProfile: (name: string) => void;
  onCreateProfile: (name: string) => void;
  onDeleteProfile: (name: string) => void;
}

export default function SettingsDrawer({
  open,
  onClose,
  settings,
  onSettingsChange,
  resyAuth,
  onResyLogin,
  onResyTokenAuth,
  onResyLogout,
  activeProfile,
  profiles,
  onSwitchProfile,
  onCreateProfile,
  onDeleteProfile,
}: Props) {
  const [local, setLocal] = useState<AppSettings>(settings);
  const [loginLoading, setLoginLoading] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [showPassword, setShowPassword] = useState(false);
  const [authMode, setAuthMode] = useState<"token" | "password">("token");
  const [tokenInput, setTokenInput] = useState(settings.resyAuthToken || "");
  const [newProfileName, setNewProfileName] = useState("");
  const [showNewProfile, setShowNewProfile] = useState(false);
  const [showCookieSync, setShowCookieSync] = useState(false);
  const [cookieSyncStatus, setCookieSyncStatus] = useState<{ synced: boolean; syncedAt?: string; cookieCount?: number }>({ synced: false });
  const [otCookieSyncStatus, setOtCookieSyncStatus] = useState<{ synced: boolean; syncedAt?: string; cookieCount?: number }>({ synced: false });
  const [showOTCookieSync, setShowOTCookieSync] = useState(false);
  const [cfSniperExpanded, setCfSniperExpanded] = useState(false);
  const [cfNtfyTopic, setCfNtfyTopic] = useState("");
  const [cfEnabledIds, setCfEnabledIds] = useState<Set<string>>(new Set());
  const [cfPartySize, setCfPartySize] = useState<Record<string, number>>({});
  const [cfSyncing, setCfSyncing] = useState(false);
  const [cfSyncResult, setCfSyncResult] = useState<{ ok?: boolean; error?: string; restaurantCount?: number } | null>(null);
  const [cfWorkerStatus, setCfWorkerStatus] = useState<{ configured: boolean; hasAuth?: boolean; restaurantCount?: number } | null>(null);

  useEffect(() => {
    if (!open) return;
    fetch("/api/resy-cookies")
      .then((r) => r.json())
      .then((d) => setCookieSyncStatus(d))
      .catch(() => {});
    fetch("/api/ot-cookies")
      .then((r) => r.json())
      .then((d) => setOtCookieSyncStatus(d))
      .catch(() => {});
    fetch("/api/cf-sync")
      .then((r) => r.json())
      .then((d) => setCfWorkerStatus(d))
      .catch(() => {});
  }, [open]);
  const [newBlackoutDate, setNewBlackoutDate] = useState("");
  const [newBlackoutNote, setNewBlackoutNote] = useState("");

  useEffect(() => {
    setLocal(settings);
    if (settings.resyAuthToken) setTokenInput(settings.resyAuthToken);
  }, [settings]);


  if (!open) return null;

  const update = (patch: Partial<AppSettings>) => {
    const next = { ...local, ...patch };
    setLocal(next);
    onSettingsChange(next);
    saveSettings(next);
  };

  const toggleDay = (day: string) => {
    const days = local.preferredDays.includes(day)
      ? local.preferredDays.filter((d) => d !== day)
      : [...local.preferredDays, day];
    update({ preferredDays: days });
  };

  const handleLogin = async () => {
    setLoginLoading(true);
    setLoginError(null);
    const result = await onResyLogin(local.resyEmail, local.resyPassword);
    if (typeof result === "string") setLoginError(result);
    setLoginLoading(false);
  };

  const handleTokenAuth = async () => {
    const token = tokenInput.trim();
    if (!token) return;
    setLoginLoading(true);
    setLoginError(null);
    const result = await onResyTokenAuth(token);
    if (typeof result === "string") {
      setLoginError(result);
    } else {
      update({ resyAuthToken: token });
    }
    setLoginLoading(false);
  };

  const handleCreateProfile = () => {
    const name = newProfileName.trim();
    if (!name) return;
    onCreateProfile(name);
    setNewProfileName("");
    setShowNewProfile(false);
  };

  return (
    <>
      <ResyCookieSync
        open={showCookieSync}
        onClose={() => {
          setShowCookieSync(false);
          fetch("/api/resy-cookies").then((r) => r.json()).then((d) => setCookieSyncStatus(d)).catch(() => {});
        }}
        onAuthToken={async (token) => {
          const result = await onResyTokenAuth(token);
          if (typeof result === "string") throw new Error(result);
          update({ resyAuthToken: token });
        }}
      />

      <div className="fixed inset-0 bg-black/40 z-40 backdrop-blur-sm" onClick={onClose} />

      <div className="fixed right-0 top-0 bottom-0 w-full max-w-md bg-white z-50 shadow-2xl overflow-y-auto">
        <div className="p-4 sm:p-6">
          {/* Header */}
          <div className="flex items-center justify-between mb-6">
            <h2 className="text-lg font-semibold text-charcoal">Settings</h2>
            <button onClick={onClose} className="p-2 hover:bg-stone-100 rounded-lg transition-colors">
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>

          {/* User Profile Switcher */}
          <section className="mb-6">
            <h3 className="text-sm font-semibold text-charcoal uppercase tracking-wider mb-2">Profile</h3>
            <div className="flex flex-wrap gap-2 mb-2">
              {profiles.map((p) => (
                <div key={p} className="flex items-center gap-1">
                  <button
                    onClick={() => onSwitchProfile(p)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${
                      activeProfile === p
                        ? "bg-charcoal text-white"
                        : "bg-stone-100 text-stone-500 hover:bg-stone-200"
                    }`}
                  >
                    {p}
                  </button>
                  {activeProfile === p && profiles.length > 1 && (
                    <button
                      onClick={() => onDeleteProfile(p)}
                      className="text-stone-300 hover:text-red-400 text-xs"
                      title="Delete profile"
                    >
                      <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                      </svg>
                    </button>
                  )}
                </div>
              ))}
              {showNewProfile ? (
                <div className="flex items-center gap-1">
                  <input
                    type="text"
                    value={newProfileName}
                    onChange={(e) => setNewProfileName(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && handleCreateProfile()}
                    placeholder="Name"
                    autoFocus
                    className="w-24 px-2 py-1.5 border border-stone-200 rounded-lg text-xs focus:outline-none focus:ring-1 focus:ring-gold/50"
                  />
                  <button onClick={handleCreateProfile} className="text-emerald-500 text-xs font-medium">Add</button>
                  <button onClick={() => setShowNewProfile(false)} className="text-stone-400 text-xs">Cancel</button>
                </div>
              ) : (
                <button
                  onClick={() => setShowNewProfile(true)}
                  className="px-3 py-1.5 rounded-lg text-xs font-medium border border-dashed border-stone-300 text-stone-400 hover:bg-stone-50"
                >
                  + New
                </button>
              )}
            </div>
          </section>

          {/* Resy Account */}
          <section className="mb-6">
            <h3 className="text-sm font-semibold text-charcoal uppercase tracking-wider mb-2">Resy Account</h3>
            {resyAuth?.authenticated ? (
              <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-3">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-sm font-medium text-emerald-800">
                      {resyAuth.firstName} {resyAuth.lastName}
                    </p>
                    <p className="text-xs text-emerald-600 mt-0.5">Auto-booking enabled</p>
                    <div className="flex items-center gap-2 mt-1">
                      <button
                        onClick={() => setShowCookieSync(true)}
                        className="text-[10px] text-stone-400 hover:text-stone-600 underline"
                      >
                        Re-sync session cookies
                      </button>
                      {cookieSyncStatus.synced ? (
                        <span className="text-[10px] text-emerald-600 bg-emerald-50 px-1.5 py-0.5 rounded-full">
                          {cookieSyncStatus.cookieCount} cookies active
                        </span>
                      ) : (
                        <span className="text-[10px] text-amber-500">no cookies synced</span>
                      )}
                    </div>
                  </div>
                  <button
                    onClick={() => { update({ resyAuthToken: "" }); onResyLogout(); }}
                    className="text-xs text-stone-400 hover:text-red-500 underline"
                  >
                    Logout
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="flex gap-1 bg-stone-100 p-0.5 rounded-lg">
                  <button
                    onClick={() => setAuthMode("token")}
                    className={`flex-1 py-1.5 rounded-md text-xs font-medium transition-colors ${
                      authMode === "token" ? "bg-white text-charcoal shadow-sm" : "text-stone-400"
                    }`}
                  >
                    Auth Token
                  </button>
                  <button
                    onClick={() => setAuthMode("password")}
                    className={`flex-1 py-1.5 rounded-md text-xs font-medium transition-colors ${
                      authMode === "password" ? "bg-white text-charcoal shadow-sm" : "text-stone-400"
                    }`}
                  >
                    Email / Password
                  </button>
                </div>

                {authMode === "token" ? (
                  <>
                    <button
                      onClick={() => setShowCookieSync(true)}
                      className="w-full flex items-center justify-center gap-2 px-3 py-3 bg-charcoal text-white rounded-xl text-sm font-medium hover:bg-charcoal/80 transition-colors"
                    >
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                      </svg>
                      Sync from Resy.com
                    </button>
                    <div className="flex items-center justify-between -mt-1">
                      <p className="text-[10px] text-stone-400">Opens resy.com, runs a script to grab your token + cookies.</p>
                      {cookieSyncStatus.synced ? (
                        <span className="text-[10px] text-emerald-600 bg-emerald-50 px-1.5 py-0.5 rounded-full shrink-0 ml-2 whitespace-nowrap">
                          {cookieSyncStatus.cookieCount} cookies
                        </span>
                      ) : (
                        <span className="text-[10px] text-stone-400 shrink-0 ml-2">not synced</span>
                      )}
                    </div>
                    <div className="relative flex items-center gap-2">
                      <div className="flex-1 h-px bg-stone-200" />
                      <span className="text-[10px] text-stone-400 shrink-0">or paste token manually</span>
                      <div className="flex-1 h-px bg-stone-200" />
                    </div>
                    <textarea
                      placeholder="Paste your Resy auth token here..."
                      value={tokenInput}
                      onChange={(e) => setTokenInput(e.target.value)}
                      rows={2}
                      className="w-full px-3 py-2 border border-stone-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-gold/50 font-mono text-[11px] resize-none"
                    />
                    <button
                      onClick={handleTokenAuth}
                      disabled={loginLoading || !tokenInput.trim()}
                      className="w-full py-2.5 bg-stone-100 text-charcoal rounded-xl text-sm font-medium hover:bg-stone-200 transition-colors disabled:opacity-40"
                    >
                      {loginLoading ? "Validating..." : "Connect with Token"}
                    </button>
                    <p className="text-[10px] text-stone-400">Find token in DevTools → Network → any api.resy.com request → <strong>x-resy-auth-token</strong> header.</p>
                  </>
                ) : (
                  <>
                    <input
                      type="email"
                      placeholder="Resy email"
                      value={local.resyEmail}
                      onChange={(e) => update({ resyEmail: e.target.value })}
                      className="w-full px-3 py-2.5 border border-stone-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-gold/50"
                    />
                    <div className="relative">
                      <input
                        type={showPassword ? "text" : "password"}
                        placeholder="Resy password"
                        value={local.resyPassword}
                        onChange={(e) => update({ resyPassword: e.target.value })}
                        className="w-full px-3 py-2.5 border border-stone-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-gold/50 pr-16"
                      />
                      <button
                        type="button"
                        onClick={() => setShowPassword(!showPassword)}
                        className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-stone-400 hover:text-stone-600"
                      >
                        {showPassword ? "Hide" : "Show"}
                      </button>
                    </div>
                    <button
                      onClick={handleLogin}
                      disabled={loginLoading || !local.resyEmail || !local.resyPassword}
                      className="w-full py-2.5 bg-charcoal text-white rounded-xl text-sm font-medium hover:bg-charcoal/90 transition-colors disabled:opacity-40"
                    >
                      {loginLoading ? "Logging in..." : "Connect Resy Account"}
                    </button>
                    <div className="flex items-center justify-between">
                      <p className="text-[10px] text-amber-500">Resy may block automated login. Use Auth Token if this fails.</p>
                      <a
                        href="https://resy.com/password-reset"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-[10px] text-stone-400 hover:text-stone-600 underline shrink-0 ml-2"
                      >
                        Forgot password?
                      </a>
                    </div>
                  </>
                )}
                {loginError && <p className="text-xs text-red-500">{loginError}</p>}
              </div>
            )}
          </section>

          {/* OpenTable Cookies */}
          <section className="mb-6">
            <h3 className="text-sm font-semibold text-charcoal uppercase tracking-wider mb-2">OpenTable Session</h3>
            <div className="space-y-2">
              <button
                onClick={() => setShowOTCookieSync(true)}
                className="w-full flex items-center justify-center gap-2 px-3 py-3 bg-charcoal text-white rounded-xl text-sm font-medium hover:bg-charcoal/80 transition-colors"
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                </svg>
                Sync from OpenTable.com
              </button>
              <div className="flex items-center justify-between">
                <p className="text-[10px] text-stone-400">Required to monitor OpenTable availability.</p>
                {otCookieSyncStatus.synced ? (
                  <span className="text-[10px] text-emerald-600 bg-emerald-50 px-1.5 py-0.5 rounded-full shrink-0 ml-2 whitespace-nowrap">
                    {otCookieSyncStatus.cookieCount} cookies active
                  </span>
                ) : (
                  <span className="text-[10px] text-stone-400 shrink-0 ml-2">not synced</span>
                )}
              </div>
            </div>
            {showOTCookieSync && (
              <div className="mt-3 p-3 bg-blue-50 border border-blue-200 rounded-xl space-y-2">
                <p className="text-xs font-medium text-blue-800">Sync OpenTable Cookies</p>
                <ol className="text-[11px] text-blue-700 space-y-1 list-decimal list-inside">
                  <li>Open <a href="https://www.opentable.com" target="_blank" rel="noopener noreferrer" className="underline font-medium">opentable.com</a> and log in</li>
                  <li>Open the browser console (F12 → Console)</li>
                  <li>Paste and run this bookmarklet code:</li>
                </ol>
                <div className="bg-white border border-blue-200 rounded-lg p-2 font-mono text-[9px] text-stone-600 overflow-x-auto select-all cursor-text whitespace-pre-wrap break-all">
                  {`(function(){var c=document.cookie;fetch("${typeof window !== "undefined" ? window.location.origin : ""}/api/ot-cookies",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({cookies:c})}).then(function(r){return r.json()}).then(function(d){alert(d.ok?"OpenTable cookies synced! "+d.count+" cookies saved.":"Sync failed: "+d.error)}).catch(function(e){alert("Error: "+e.message)})})();`}
                </div>
                <p className="text-[10px] text-blue-600">Or paste the JSON response here:</p>
                <textarea
                  className="w-full text-[10px] p-2 border border-blue-200 rounded-lg bg-white font-mono resize-none"
                  rows={3}
                  placeholder={'{"cookies":"..."}'}
                  onChange={async (e) => {
                    const val = e.target.value.trim();
                    if (!val) return;
                    try {
                      const parsed = JSON.parse(val);
                      const res = await fetch("/api/ot-cookies", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ cookies: parsed.cookies }),
                      });
                      const data = await res.json();
                      if (data.ok) {
                        setOtCookieSyncStatus({ synced: true, cookieCount: data.count });
                        setShowOTCookieSync(false);
                      }
                    } catch {}
                  }}
                />
                <button
                  onClick={() => setShowOTCookieSync(false)}
                  className="text-xs text-stone-400 hover:text-stone-600"
                >
                  Close
                </button>
              </div>
            )}
          </section>

          {/* Dining Preferences */}
          <section className="mb-6">
            <h3 className="text-sm font-semibold text-charcoal uppercase tracking-wider mb-2">Dining Preferences</h3>
            <div className="space-y-4">
              <div>
                <label className="text-xs text-stone-500 mb-1.5 block">Party Size</label>
                <div className="flex gap-1.5">
                  {[1, 2, 3, 4, 5, 6].map((n) => (
                    <button
                      key={n}
                      onClick={() => update({ partySize: n })}
                      className={`w-9 h-9 rounded-lg text-sm font-medium transition-colors ${
                        local.partySize === n
                          ? "bg-charcoal text-white"
                          : "bg-stone-100 text-stone-500 hover:bg-stone-200"
                      }`}
                    >
                      {n}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label className="text-xs text-stone-500 mb-1.5 block">Preferred Days</label>
                <div className="flex gap-1">
                  {DAYS.map((d) => (
                    <button
                      key={d.key}
                      onClick={() => toggleDay(d.key)}
                      className={`flex-1 py-1.5 rounded-lg text-[11px] font-medium transition-colors ${
                        local.preferredDays.includes(d.key)
                          ? "bg-charcoal text-white"
                          : "bg-stone-100 text-stone-400 hover:bg-stone-200"
                      }`}
                    >
                      {d.label}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label className="text-xs text-stone-500 mb-2 block">Time Windows</label>
                <div className="space-y-1.5">
                  {DAYS.filter((d) => local.preferredDays.includes(d.key)).map((d) => {
                    const tw = local.dayTimeWindows?.[d.key] || { start: "18:00", end: "21:30" };
                    return (
                      <div key={d.key} className="flex items-center gap-1.5">
                        <span className="text-[11px] font-medium text-charcoal w-8">{d.label}</span>
                        <input
                          type="time"
                          value={tw.start}
                          onChange={(e) => {
                            const windows = { ...local.dayTimeWindows, [d.key]: { ...tw, start: e.target.value } };
                            update({ dayTimeWindows: windows });
                          }}
                          className="flex-1 px-1.5 py-1 border border-stone-200 rounded text-[11px]"
                        />
                        <span className="text-[10px] text-stone-400">-</span>
                        <input
                          type="time"
                          value={tw.end}
                          onChange={(e) => {
                            const windows = { ...local.dayTimeWindows, [d.key]: { ...tw, end: e.target.value } };
                            update({ dayTimeWindows: windows });
                          }}
                          className="flex-1 px-1.5 py-1 border border-stone-200 rounded text-[11px]"
                        />
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          </section>

          {/* Blackout Dates */}
          <section className="mb-6">
            <h3 className="text-sm font-semibold text-charcoal uppercase tracking-wider mb-2">Blackout Dates</h3>
            <p className="text-[10px] text-stone-400 mb-2">Dates to skip for auto-book and notifications</p>
            <div className="space-y-2">
              {(local.blackoutDates ?? []).map((bd, i) => (
                <div key={i} className="flex items-center gap-2 bg-stone-50 rounded-lg px-2.5 py-1.5">
                  <span className="text-xs font-medium text-charcoal">{bd.date}</span>
                  {bd.note && <span className="text-[10px] text-stone-400 truncate flex-1">{bd.note}</span>}
                  <button
                    onClick={() => {
                      const dates = (local.blackoutDates ?? []).filter((_, j) => j !== i);
                      update({ blackoutDates: dates });
                    }}
                    className="text-stone-300 hover:text-red-400 shrink-0"
                  >
                    <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                    </svg>
                  </button>
                </div>
              ))}
              <div className="flex gap-1.5">
                <input
                  type="date"
                  value={newBlackoutDate}
                  onChange={(e) => setNewBlackoutDate(e.target.value)}
                  className="flex-1 px-2 py-1.5 border border-stone-200 rounded-lg text-xs"
                />
                <input
                  type="text"
                  placeholder="Note (optional)"
                  value={newBlackoutNote}
                  onChange={(e) => setNewBlackoutNote(e.target.value)}
                  className="flex-1 px-2 py-1.5 border border-stone-200 rounded-lg text-xs"
                />
                <button
                  onClick={() => {
                    if (!newBlackoutDate) return;
                    const dates = [...(local.blackoutDates ?? []), { date: newBlackoutDate, note: newBlackoutNote }];
                    update({ blackoutDates: dates });
                    setNewBlackoutDate("");
                    setNewBlackoutNote("");
                  }}
                  className="px-2.5 py-1.5 bg-charcoal text-white rounded-lg text-xs font-medium hover:bg-charcoal/80"
                >
                  Add
                </button>
              </div>
            </div>
          </section>

          {/* Auto-Book */}
          <section className="mb-6">
            <h3 className="text-sm font-semibold text-charcoal uppercase tracking-wider mb-2">Auto-Book</h3>
            <div className="p-3 bg-stone-50 rounded-xl">
              <p className="text-xs text-stone-600">
                Click the lightning bolt on any restaurant card to enable auto-book for that restaurant.
              </p>
              {!resyAuth?.authenticated && (
                <p className="text-xs text-amber-600 mt-1.5">Connect Resy account above to enable.</p>
              )}
            </div>
          </section>

          {/* Notifications */}
          <section className="mb-6">
            <h3 className="text-sm font-semibold text-charcoal uppercase tracking-wider mb-3">Notifications</h3>
            <div className="space-y-3">
              {/* Browser */}
              <div className="flex items-center justify-between p-3 bg-stone-50 rounded-xl">
                <div>
                  <p className="text-xs font-medium text-charcoal">Browser notifications</p>
                  <p className="text-[10px] text-stone-400">In-tab popup when new slots appear</p>
                </div>
                <button
                  onClick={() => {
                    if (!local.browserNotificationsEnabled) {
                      if (typeof Notification !== "undefined" && Notification.permission === "default") {
                        Notification.requestPermission();
                      }
                    }
                    update({ browserNotificationsEnabled: !local.browserNotificationsEnabled });
                  }}
                  className={`w-10 h-5.5 rounded-full transition-colors shrink-0 relative ${local.browserNotificationsEnabled ? "bg-charcoal" : "bg-stone-300"}`}
                  style={{ width: 40, height: 22 }}
                >
                  <div className={`absolute top-0.5 w-4.5 h-4.5 rounded-full bg-white shadow-sm transition-transform ${local.browserNotificationsEnabled ? "translate-x-5" : "translate-x-0.5"}`} style={{ width: 18, height: 18, left: local.browserNotificationsEnabled ? 20 : 2 }} />
                </button>
              </div>

              {/* ntfy.sh */}
              <div className="p-3 bg-stone-50 rounded-xl space-y-2">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-xs font-medium text-charcoal">ntfy.sh push</p>
                    <p className="text-[10px] text-stone-400">Free mobile + desktop push (iOS/Android app)</p>
                  </div>
                  <button
                    onClick={() => update({ ntfyEnabled: !local.ntfyEnabled })}
                    className={`rounded-full transition-colors shrink-0 relative ${local.ntfyEnabled ? "bg-charcoal" : "bg-stone-300"}`}
                    style={{ width: 40, height: 22 }}
                  >
                    <div className={`absolute top-0.5 rounded-full bg-white shadow-sm transition-all`} style={{ width: 18, height: 18, left: local.ntfyEnabled ? 20 : 2 }} />
                  </button>
                </div>
                {local.ntfyEnabled && (
                  <div>
                    <input
                      type="text"
                      placeholder="e.g. wolfepack-eats"
                      value={local.ntfyTopic}
                      onChange={(e) => update({ ntfyTopic: e.target.value })}
                      className="w-full px-2.5 py-1.5 border border-stone-200 rounded-lg text-xs focus:outline-none focus:ring-1 focus:ring-gold/50"
                    />
                    {local.ntfyTopic && (
                      <a
                        href={`https://ntfy.sh/${local.ntfyTopic}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-[10px] text-blue-500 hover:underline mt-0.5 block"
                      >
                        Subscribe at ntfy.sh/{local.ntfyTopic} →
                      </a>
                    )}
                  </div>
                )}
              </div>

              {/* Webhook */}
              <div className="p-3 bg-stone-50 rounded-xl space-y-2">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-xs font-medium text-charcoal">Webhook</p>
                    <p className="text-[10px] text-stone-400">Discord, Slack, or custom POST</p>
                  </div>
                  <button
                    onClick={() => update({ webhookEnabled: !local.webhookEnabled })}
                    className={`rounded-full transition-colors shrink-0 relative ${local.webhookEnabled ? "bg-charcoal" : "bg-stone-300"}`}
                    style={{ width: 40, height: 22 }}
                  >
                    <div className={`absolute top-0.5 rounded-full bg-white shadow-sm transition-all`} style={{ width: 18, height: 18, left: local.webhookEnabled ? 20 : 2 }} />
                  </button>
                </div>
                {local.webhookEnabled && (
                  <div className="space-y-1.5">
                    <div className="flex gap-1">
                      {(["discord", "slack", "generic"] as const).map((t) => (
                        <button
                          key={t}
                          onClick={() => update({ webhookType: t })}
                          className={`flex-1 py-1 rounded text-[11px] font-medium transition-colors ${local.webhookType === t ? "bg-charcoal text-white" : "bg-stone-200 text-stone-500 hover:bg-stone-300"}`}
                        >
                          {t === "generic" ? "Generic" : t.charAt(0).toUpperCase() + t.slice(1)}
                        </button>
                      ))}
                    </div>
                    <input
                      type="url"
                      placeholder={local.webhookType === "discord" ? "https://discord.com/api/webhooks/..." : local.webhookType === "slack" ? "https://hooks.slack.com/services/..." : "https://your-endpoint.com/hook"}
                      value={local.webhookUrl}
                      onChange={(e) => update({ webhookUrl: e.target.value })}
                      className="w-full px-2.5 py-1.5 border border-stone-200 rounded-lg text-xs focus:outline-none focus:ring-1 focus:ring-gold/50 font-mono"
                    />
                  </div>
                )}
              </div>
            </div>
          </section>

          {/* Guest Info */}
          <section className="mb-6">
            <h3 className="text-sm font-semibold text-charcoal uppercase tracking-wider mb-3">Guest Info</h3>
            <p className="text-[11px] text-stone-400 mb-3">Required for SevenRooms bookings (Tokyo Record Bar, Pearlbox, etc.)</p>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="text-[11px] text-stone-500 mb-1 block">First name</label>
                <input
                  type="text"
                  placeholder="Garrett"
                  value={local.guestFirstName}
                  onChange={(e) => update({ guestFirstName: e.target.value })}
                  className="w-full px-2.5 py-1.5 border border-stone-200 rounded-lg text-xs focus:outline-none focus:ring-1 focus:ring-gold/50"
                />
              </div>
              <div>
                <label className="text-[11px] text-stone-500 mb-1 block">Last name</label>
                <input
                  type="text"
                  placeholder="Wolfe"
                  value={local.guestLastName}
                  onChange={(e) => update({ guestLastName: e.target.value })}
                  className="w-full px-2.5 py-1.5 border border-stone-200 rounded-lg text-xs focus:outline-none focus:ring-1 focus:ring-gold/50"
                />
              </div>
              <div>
                <label className="text-[11px] text-stone-500 mb-1 block">Email</label>
                <input
                  type="email"
                  placeholder="you@example.com"
                  value={local.guestEmail}
                  onChange={(e) => update({ guestEmail: e.target.value })}
                  className="w-full px-2.5 py-1.5 border border-stone-200 rounded-lg text-xs focus:outline-none focus:ring-1 focus:ring-gold/50"
                />
              </div>
              <div>
                <label className="text-[11px] text-stone-500 mb-1 block">Phone</label>
                <input
                  type="tel"
                  placeholder="2125551234"
                  value={local.guestPhone}
                  onChange={(e) => update({ guestPhone: e.target.value })}
                  className="w-full px-2.5 py-1.5 border border-stone-200 rounded-lg text-xs focus:outline-none focus:ring-1 focus:ring-gold/50"
                />
              </div>
            </div>
          </section>

          {/* CF Sniper */}
          <section className="mb-6">
            <button
              onClick={() => setCfSniperExpanded(!cfSniperExpanded)}
              className="w-full flex items-center justify-between mb-2"
            >
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-semibold text-charcoal uppercase tracking-wider">CF Sniper</h3>
                {cfWorkerStatus?.hasAuth ? (
                  <span className="text-[10px] bg-emerald-50 text-emerald-600 px-1.5 py-0.5 rounded-full">active</span>
                ) : (
                  <span className="text-[10px] bg-stone-100 text-stone-400 px-1.5 py-0.5 rounded-full">not synced</span>
                )}
              </div>
              <svg className={`w-4 h-4 text-stone-400 transition-transform ${cfSniperExpanded ? "rotate-180" : ""}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
              </svg>
            </button>

            {cfSniperExpanded && (
              <div className="space-y-3">
                <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl">
                  <p className="text-xs text-amber-800 font-medium">Auto-books at exact drop time — no browser required</p>
                  <p className="text-[10px] text-amber-600 mt-0.5">Runs on Cloudflare&apos;s edge network, bypassing Imperva WAF. Fires every minute, books the instant slots open.</p>
                </div>

                {!cfWorkerStatus?.configured ? (
                  <div className="p-3 bg-stone-50 rounded-xl text-xs text-stone-500 space-y-1">
                    <p className="font-medium">Setup required:</p>
                    <ol className="list-decimal list-inside space-y-1 text-[11px]">
                      <li>Deploy CF Worker: <code className="bg-stone-200 px-1 rounded">cd cf-worker && npx wrangler deploy</code></li>
                      <li>Add <code className="bg-stone-200 px-1 rounded">RESY_RELAY_URL</code> to Vercel env vars</li>
                      <li>Add <code className="bg-stone-200 px-1 rounded">RESY_RELAY_SECRET</code> matching the Worker secret</li>
                      <li>Redeploy Vercel, then sync below</li>
                    </ol>
                  </div>
                ) : (
                  <>
                    <div>
                      <label className="text-xs text-stone-500 mb-1 block">ntfy.sh push topic</label>
                      <input
                        type="text"
                        placeholder="e.g. hopeyeats-garrett"
                        value={cfNtfyTopic}
                        onChange={(e) => setCfNtfyTopic(e.target.value)}
                        className="w-full px-3 py-2 border border-stone-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-gold/50"
                      />
                      <p className="text-[10px] text-stone-400 mt-0.5">Get push notifications when reservations are booked. Subscribe at ntfy.sh/&lt;topic&gt;.</p>
                    </div>

                    <div>
                      <label className="text-xs text-stone-500 mb-2 block">Restaurants to auto-snipe at drop time</label>
                      <div className="space-y-2 max-h-64 overflow-y-auto">
                        {restaurants
                          .filter(r => r.reservationMethod === "resy" || r.reservationMethod === "both")
                          .filter(r => r.resyVenueId)
                          .map(r => {
                            const isEnabled = cfEnabledIds.has(r.id);
                            const ps = cfPartySize[r.id] ?? 2;
                            return (
                              <div key={r.id} className={`flex items-center gap-2 p-2 rounded-lg border transition-colors ${isEnabled ? "border-charcoal bg-charcoal/5" : "border-stone-200 bg-stone-50"}`}>
                                <button
                                  onClick={() => {
                                    const next = new Set(cfEnabledIds);
                                    if (isEnabled) next.delete(r.id); else next.add(r.id);
                                    setCfEnabledIds(next);
                                  }}
                                  className={`w-8 h-4 rounded-full transition-colors shrink-0 ${isEnabled ? "bg-charcoal" : "bg-stone-300"}`}
                                >
                                  <div className={`w-3 h-3 rounded-full bg-white mx-0.5 transition-transform ${isEnabled ? "translate-x-4" : "translate-x-0"}`} />
                                </button>
                                <div className="flex-1 min-w-0">
                                  <p className="text-xs font-medium text-charcoal truncate">{r.name}</p>
                                  <p className="text-[10px] text-stone-400">
                                    {r.bookingTime ?? "rolling"} · {r.advanceDays}d advance
                                  </p>
                                </div>
                                {isEnabled && (
                                  <div className="flex items-center gap-1 shrink-0">
                                    <span className="text-[10px] text-stone-400">party</span>
                                    {[1,2,3,4].map(n => (
                                      <button
                                        key={n}
                                        onClick={() => setCfPartySize(prev => ({ ...prev, [r.id]: n }))}
                                        className={`w-5 h-5 rounded text-[10px] font-medium ${ps === n ? "bg-charcoal text-white" : "bg-stone-200 text-stone-500"}`}
                                      >
                                        {n}
                                      </button>
                                    ))}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                      </div>
                    </div>

                    {cfSyncResult && (
                      <div className={`p-2 rounded-lg text-xs ${cfSyncResult.ok ? "bg-emerald-50 text-emerald-700" : "bg-red-50 text-red-600"}`}>
                        {cfSyncResult.ok
                          ? `Synced ${cfSyncResult.restaurantCount} restaurants to CF Worker`
                          : cfSyncResult.error}
                      </div>
                    )}

                    <button
                      disabled={cfSyncing || !resyAuth?.authenticated || cfEnabledIds.size === 0}
                      onClick={async () => {
                        if (!resyAuth?.authToken) return;
                        setCfSyncing(true);
                        setCfSyncResult(null);
                        const authToken = resyAuth.authToken;
                        const paymentMethodId = resyAuth.paymentMethodId ?? 0;
                        const enabledRestaurants = restaurants
                          .filter(r => cfEnabledIds.has(r.id) && r.resyVenueId)
                          .map(r => ({
                            id: r.id,
                            name: r.name,
                            resyVenueId: r.resyVenueId!,
                            advanceDays: r.advanceDays,
                            bookingTime: r.bookingTime ? r.bookingTime.replace(/\s*(AM|PM)\s*ET.*/i, "").replace(/:00$/, "").trim() : "10:00",
                            partySize: cfPartySize[r.id] ?? 2,
                            preferredTimes: [],
                            enabled: true,
                          }));
                        try {
                          const res = await fetch("/api/cf-sync", {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ authToken, paymentMethodId, ntfyTopic: cfNtfyTopic || undefined, restaurants: enabledRestaurants }),
                          });
                          const data = await res.json();
                          setCfSyncResult(data);
                        } catch (e) {
                          setCfSyncResult({ error: String(e) });
                        } finally {
                          setCfSyncing(false);
                        }
                      }}
                      className="w-full py-2.5 bg-charcoal text-white rounded-xl text-sm font-medium hover:bg-charcoal/90 transition-colors disabled:opacity-40"
                    >
                      {cfSyncing ? "Syncing..." : `Sync ${cfEnabledIds.size} restaurant${cfEnabledIds.size !== 1 ? "s" : ""} to CF Sniper`}
                    </button>

                    {!resyAuth?.authenticated && (
                      <p className="text-[10px] text-amber-500">Connect Resy account first.</p>
                    )}
                    {cfEnabledIds.size === 0 && resyAuth?.authenticated && (
                      <p className="text-[10px] text-stone-400">Enable at least one restaurant above.</p>
                    )}
                  </>
                )}
              </div>
            )}
          </section>

        </div>
      </div>
    </>
  );
}
