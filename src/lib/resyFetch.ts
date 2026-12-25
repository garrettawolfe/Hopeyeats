/**
 * Every request the app makes to Resy goes through here.
 *
 * Resy refuses requests from the Railway server's address, but accepts them
 * from the owner's Cloudflare Worker. With RESY_VIA_WORKER=1 (and the Worker's
 * URL and secret set) requests are handed to that one Worker, which makes them
 * and passes Resy's answer back unchanged. Without it, requests go direct.
 *
 * This is one fixed route, not a way to keep dodging a block: if Resy refuses
 * the Worker too, callers see the refusal and the usual pause applies.
 */

interface Relay {
  url: string;
  secret: string;
}

export function resyRelay(env: NodeJS.ProcessEnv = process.env): Relay | null {
  if (env.RESY_VIA_WORKER !== "1") return null;
  const url = env.RESY_RELAY_URL?.trim().replace(/\/+$/, "");
  const secret = env.RESY_RELAY_SECRET?.trim();
  if (!url || !secret || !/^https:\/\//i.test(url)) return null;
  return { url, secret };
}

const NO_BODY = new Set([204, 205, 304]);

export async function resyFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const relay = resyRelay();
  if (!relay) return fetch(url, init);

  const res = await fetch(`${relay.url}/fetch`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-API-Key": relay.secret },
    body: JSON.stringify({
      url,
      method: (init.method ?? "GET").toUpperCase(),
      headers: Object.fromEntries(new Headers(init.headers).entries()),
      ...(typeof init.body === "string" ? { body: init.body } : {}),
    }),
    signal: init.signal,
  });
  // Anything not marked as Resy's own answer is the Worker failing, which says nothing about Resy.
  if (res.headers.get("x-resy-relay") !== "upstream") {
    await res.body?.cancel().catch(() => {});
    throw new Error(`Cloudflare Worker could not relay the request (HTTP ${res.status})`);
  }

  const headers = new Headers();
  const type = res.headers.get("content-type");
  if (type) headers.set("content-type", type);
  try {
    for (const cookie of JSON.parse(res.headers.get("x-resy-set-cookie") ?? "[]") as string[]) headers.append("set-cookie", cookie);
  } catch {
    /* cookies are optional */
  }
  return new Response(NO_BODY.has(res.status) ? null : res.body, { status: res.status, headers });
}
