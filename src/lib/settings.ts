/**
 * Per-profile settings, kept in this browser's localStorage.
 *
 * What lives here: preferences and the user's own Resy auth token. The Resy
 * token is sent to the server only with requests that need it. Passwords are
 * never stored (older versions stored the Resy password; it is stripped on load).
 */

import { DEFAULT_DAY_WINDOW } from "@/lib/slotFilters";

export interface DayTimeWindow {
  start: string; // "18:30"
  end: string; // "21:30"
}

export interface BlackoutDate {
  date: string; // YYYY-MM-DD
  note: string;
}

export interface AppSettings {
  resyEmail: string;
  resyAuthToken: string;
  // Dining preferences
  partySize: number;
  preferredDays: string[];
  dayTimeWindows: Record<string, DayTimeWindow>;
  blackoutDates: BlackoutDate[];
  // Per-user persistent state
  autoBookIds: string[];
  monitoredIds: string[];
  /** restaurants synced to the Cloudflare drop-time Worker */
  workerRestaurantIds: string[];
  /** alerts the person switched on at other platforms: "<platform>:<restaurant id>" */
  platformAlerts: string[];
  // Notifications
  browserNotificationsEnabled: boolean;
  ntfyEnabled: boolean;
  ntfyTopic: string;
  webhookEnabled: boolean;
  webhookUrl: string;
  webhookType: "discord" | "slack" | "generic";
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

export const DEFAULT_SETTINGS: AppSettings = {
  resyEmail: "",
  resyAuthToken: "",
  partySize: 2,
  preferredDays: ["thursday", "friday", "saturday"],
  dayTimeWindows: DEFAULT_DAY_TIME_WINDOWS,
  blackoutDates: [],
  autoBookIds: [],
  monitoredIds: [],
  workerRestaurantIds: [],
  platformAlerts: [],
  browserNotificationsEnabled: true,
  ntfyEnabled: false,
  ntfyTopic: "",
  webhookEnabled: false,
  webhookUrl: "",
  webhookType: "discord",
};

export const SETTINGS_DAYS = [
  { key: "monday", label: "Mon" },
  { key: "tuesday", label: "Tue" },
  { key: "wednesday", label: "Wed" },
  { key: "thursday", label: "Thu" },
  { key: "friday", label: "Fri" },
  { key: "saturday", label: "Sat" },
  { key: "sunday", label: "Sun" },
] as const;

const PROFILES_KEY = "wolfepack_profiles";
const ACTIVE_PROFILE_KEY = "wolfepack_active_profile";

function profileStorageKey(name: string): string {
  return `wolfepack_profile_${name.toLowerCase().replace(/\s+/g, "_")}`;
}

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null; // private mode / blocked storage
  }
}

export function getProfiles(): string[] {
  try {
    const raw = storage()?.getItem(PROFILES_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === "string") : [];
  } catch {
    return [];
  }
}

export function getActiveProfile(): string | null {
  return storage()?.getItem(ACTIVE_PROFILE_KEY) ?? null;
}

export function setActiveProfile(name: string): void {
  try {
    storage()?.setItem(ACTIVE_PROFILE_KEY, name);
  } catch {
    /* storage full or blocked */
  }
}

export function addProfile(name: string): void {
  const profiles = getProfiles();
  if (!profiles.includes(name)) {
    profiles.push(name);
    try {
      storage()?.setItem(PROFILES_KEY, JSON.stringify(profiles));
    } catch {
      /* ignore */
    }
  }
}

export function deleteProfile(name: string): void {
  const s = storage();
  if (!s) return;
  s.setItem(PROFILES_KEY, JSON.stringify(getProfiles().filter((p) => p !== name)));
  s.removeItem(profileStorageKey(name));
  if (getActiveProfile() === name) s.removeItem(ACTIVE_PROFILE_KEY);
}

/**
 * Turn whatever is in storage into valid settings: fill defaults, drop unknown
 * and retired keys (notably any stored password), and repair bad shapes.
 */
export function normalizeSettings(raw: unknown): AppSettings {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const strArray = (v: unknown, fallback: string[]) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : fallback);
  const str = (v: unknown, fallback = "") => (typeof v === "string" ? v : fallback);
  const bool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback);

  const windows: Record<string, DayTimeWindow> = {};
  const rawWindows = r.dayTimeWindows && typeof r.dayTimeWindows === "object" ? (r.dayTimeWindows as Record<string, unknown>) : DEFAULT_DAY_TIME_WINDOWS;
  for (const [day, w] of Object.entries(rawWindows)) {
    const win = w as Partial<DayTimeWindow> | null;
    if (win && typeof win.start === "string" && typeof win.end === "string") windows[day] = { start: win.start, end: win.end };
  }

  const preferredDays = strArray(r.preferredDays, DEFAULT_SETTINGS.preferredDays);
  // Every preferred day has an explicit window, so what the UI shows is what gets applied.
  for (const day of preferredDays) {
    if (!windows[day]) windows[day] = { ...DEFAULT_DAY_WINDOW };
  }

  const partySize = Number(r.partySize);
  const webhookType = r.webhookType === "slack" || r.webhookType === "generic" ? r.webhookType : "discord";

  return {
    resyEmail: str(r.resyEmail),
    resyAuthToken: str(r.resyAuthToken),
    partySize: Number.isInteger(partySize) && partySize >= 1 && partySize <= 10 ? partySize : DEFAULT_SETTINGS.partySize,
    preferredDays,
    dayTimeWindows: windows,
    blackoutDates: Array.isArray(r.blackoutDates)
      ? (r.blackoutDates as Array<Partial<BlackoutDate>>)
          .filter((b) => b && typeof b.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(b.date))
          .map((b) => ({ date: b.date as string, note: str(b.note) }))
      : [],
    autoBookIds: strArray(r.autoBookIds, []),
    monitoredIds: strArray(r.monitoredIds, []),
    workerRestaurantIds: strArray(r.workerRestaurantIds, []),
    platformAlerts: strArray(r.platformAlerts, []),
    browserNotificationsEnabled: bool(r.browserNotificationsEnabled, true),
    ntfyEnabled: bool(r.ntfyEnabled, false),
    ntfyTopic: str(r.ntfyTopic),
    webhookEnabled: bool(r.webhookEnabled, false),
    webhookUrl: str(r.webhookUrl),
    webhookType,
  };
}

export function loadSettings(profileName?: string): AppSettings {
  const name = profileName ?? getActiveProfile();
  const s = storage();
  if (!name || !s) return normalizeSettings(null);
  try {
    const stored = s.getItem(profileStorageKey(name));
    if (!stored) return normalizeSettings(null);
    const parsed = JSON.parse(stored) as Record<string, unknown>;
    const settings = normalizeSettings(parsed);
    if ("resyPassword" in parsed) {
      // Retired field: rewrite the stored profile without it.
      s.setItem(profileStorageKey(name), JSON.stringify(settings));
    }
    return settings;
  } catch {
    return normalizeSettings(null);
  }
}

export function saveSettings(settings: AppSettings, profileName?: string): void {
  const name = profileName ?? getActiveProfile();
  if (!name) return;
  try {
    storage()?.setItem(profileStorageKey(name), JSON.stringify(normalizeSettings(settings)));
  } catch {
    /* storage full or blocked */
  }
}
