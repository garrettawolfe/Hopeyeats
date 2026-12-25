/**
 * Browser-side fetch wrapper for this app's own API.
 * If the server says the session is gone, it tells the AuthGate so the login
 * screen comes back instead of every feature silently failing.
 */

export const SIGNED_OUT_EVENT = "hopeyeats:signed-out";

export async function apiFetch(input: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(input, { credentials: "same-origin", ...init });
  if (res.status === 401 || res.status === 503) {
    // Only our auth guard uses these codes; peek at a clone so callers can still read the body.
    try {
      const data = (await res.clone().json()) as { code?: string };
      if (data.code === "unauthenticated" || data.code === "auth_not_configured") {
        window.dispatchEvent(new CustomEvent(SIGNED_OUT_EVENT));
      }
    } catch {
      /* not JSON — not ours */
    }
  }
  return res;
}

/** A random id for this browser tab, used to keep its monitor state separate on the server. */
export function getClientId(): string {
  const KEY = "hopeyeats:client-id";
  try {
    let id = sessionStorage.getItem(KEY);
    if (!id) {
      id = (crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`).replace(/[^\w-]/g, "");
      sessionStorage.setItem(KEY, id);
    }
    return id;
  } catch {
    return "default";
  }
}

/**
 * Show a browser notification if the platform allows it. Returns false when it
 * could not (no permission, or a mobile browser that only allows notifications
 * from an installed app / service worker).
 */
export function showBrowserNotification(title: string, body: string, tag: string): boolean {
  try {
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return false;
    new Notification(title, { body, tag });
    return true;
  } catch {
    return false;
  }
}
