/**
 * The public base URL of this deployment, used for callbacks that an outside
 * service (QStash) must be able to reach hours later.
 *
 * Resolution order:
 *   1. APP_URL                — explicit, e.g. https://hopeyeats-production.up.railway.app
 *   2. RAILWAY_PUBLIC_DOMAIN  — set automatically by Railway when the service has a public domain
 *   3. http://localhost:<PORT> — development only
 *
 * In production there is no silent fallback: scheduling a callback to
 * localhost would look like success and then never fire.
 */

export class AppUrlError extends Error {}

function normalise(raw: string): string {
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new AppUrlError(`APP_URL is not a valid URL: "${raw}"`);
  }
  return url.origin;
}

function isLocalHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "0.0.0.0" || hostname === "[::1]" || hostname.endsWith(".local");
}

export function getPublicAppUrl(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.APP_URL?.trim();
  const railway = env.RAILWAY_PUBLIC_DOMAIN?.trim();
  const isProduction = env.NODE_ENV === "production";

  const candidate = explicit || railway;
  if (candidate) {
    const origin = normalise(candidate);
    if (isProduction && isLocalHost(new URL(origin).hostname)) {
      throw new AppUrlError(
        `APP_URL points at ${origin}, which an outside scheduler cannot reach. Set APP_URL to the public https URL of this app.`,
      );
    }
    return origin;
  }

  if (isProduction) {
    throw new AppUrlError(
      "Cannot schedule: this server does not know its own public URL. Set APP_URL (e.g. https://your-app.up.railway.app) or give the Railway service a public domain so RAILWAY_PUBLIC_DOMAIN is set.",
    );
  }
  return `http://localhost:${env.PORT ?? "3000"}`;
}

/**
 * Basic guard for URLs a signed-in user asks the server to POST to (webhooks,
 * custom ntfy servers): https only, no localhost / private-network literals.
 */
export function isSafeOutboundUrl(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  // A trailing dot is the same host; strip it so "localhost." cannot slip through.
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  if (!host.includes(".")) return false; // single-label names are internal
  if (isLocalHost(host) || host.endsWith(".internal") || host.endsWith(".local") || host.endsWith(".localhost")) return false;
  if (url.username || url.password) return false;
  // Private, loopback, link-local and carrier-grade NAT ranges; any other bare IP is refused too.
  if (/^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(host)) return false;
  if (/^\d+(\.\d+){0,3}$/.test(host) || /^0x/i.test(host)) return false;
  if (host.startsWith("[")) return false; // IPv6 literals
  return true;
}
