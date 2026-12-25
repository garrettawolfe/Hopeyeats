/// <reference types="vite/client" />
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readdirSync, statSync } from "node:fs";
import path from "node:path";

/**
 * Every API route handler must refuse an anonymous caller before doing
 * anything else. This test discovers the routes from disk, so a new route
 * without a guard fails here rather than in production.
 */

const API_DIR = path.resolve(__dirname, "../app/api");
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

/** Routes that are reachable without a session, and what protects them instead. */
const EXEMPT: Record<string, string> = {
  "session": "this is the login endpoint",
};
/** Routes authenticated by a QStash signature instead of a session. */
const SIGNATURE_ROUTES = new Set(["cron/snipe-scheduler"]);

// Vite can only resolve dynamic imports it can see statically, so load through a glob.
const loaders = import.meta.glob("../app/api/**/route.ts") as Record<string, () => Promise<Record<string, unknown>>>;
function loadRoute(route: string): Promise<Record<string, unknown>> {
  const loader = loaders[`../app/api/${route}/route.ts`];
  if (!loader) throw new Error(`route on disk but not loadable: ${route}`);
  return loader();
}

function findRoutes(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...findRoutes(full, prefix ? `${prefix}/${name}` : name));
    else if (name === "route.ts") out.push(prefix);
  }
  return out.sort();
}

const routes = findRoutes(API_DIR);
const saved = { ...process.env };

beforeAll(() => {
  process.env.APP_PASSWORD = "correct horse battery";
  // No Redis / QStash / worker config: nothing below may get far enough to need them.
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.QSTASH_CURRENT_SIGNING_KEY;
  delete process.env.QSTASH_NEXT_SIGNING_KEY;
});
afterAll(() => {
  process.env = { ...saved };
});

function anonymous(route: string, method: string): Request {
  const hasBody = method !== "GET";
  return new Request(`https://app.example.com/api/${route}`, {
    method,
    headers: { host: "app.example.com", ...(hasBody ? { "content-type": "application/json" } : {}) },
    ...(hasBody ? { body: JSON.stringify({ authToken: "x", restaurantIds: ["lartusi"], cookies: "a=b" }) } : {}),
  });
}

describe("API route guards", () => {
  it("finds the routes", () => {
    expect(routes.length).toBeGreaterThanOrEqual(10);
    expect(routes).toContain("resy-book");
    expect(routes).toContain("scheduled-snipes");
  });

  for (const route of routes) {
    describe(`/api/${route}`, () => {
      for (const method of METHODS) {
        it(`${method} rejects an anonymous caller`, async () => {
          const mod = await loadRoute(route);
          const handler = mod[method] as ((req: Request) => Promise<Response>) | undefined;
          if (!handler) return; // method not implemented
          if (route in EXEMPT) return;

          const res = await handler(anonymous(route, method));
          expect(res.status, `${method} /api/${route} must be 401 for anonymous callers`).toBe(401);

          if (!SIGNATURE_ROUTES.has(route)) {
            const body = (await res.json()) as { code?: string };
            expect(body.code).toBe("unauthenticated");
          }
        });

        it(`${method} fails closed when APP_PASSWORD is not set`, async () => {
          const mod = await loadRoute(route);
          const handler = mod[method] as ((req: Request) => Promise<Response>) | undefined;
          if (!handler || route in EXEMPT || SIGNATURE_ROUTES.has(route)) return;
          const pw = process.env.APP_PASSWORD;
          delete process.env.APP_PASSWORD;
          try {
            const res = await handler(anonymous(route, method));
            expect(res.status).toBe(503);
          } finally {
            process.env.APP_PASSWORD = pw;
          }
        });
      }
    });
  }

  it("only exports HTTP handlers and route config from route files", async () => {
    const allowed = new Set([...METHODS, "OPTIONS", "HEAD", "maxDuration", "dynamic", "runtime", "revalidate"]);
    for (const route of routes) {
      const mod = await loadRoute(route);
      for (const key of Object.keys(mod)) expect(allowed.has(key), `/api/${route} exports "${key}"`).toBe(true);
    }
  });
});

describe("/api/session", () => {
  it("logs in with the right password, sets an HttpOnly cookie, and that cookie passes the guard", async () => {
    const { POST, GET, DELETE } = await import("../app/api/session/route");
    const { requireSession, _resetLoginThrottle } = await import("@/lib/auth");
    _resetLoginThrottle();

    const login = (password: string, name = "Hope") =>
      POST(new Request("https://app.example.com/api/session", {
        method: "POST",
        headers: { host: "app.example.com", origin: "https://app.example.com", "content-type": "application/json", "x-forwarded-for": "9.9.9.9" },
        body: JSON.stringify({ name, password }),
      }));

    const bad = await login("wrong password!");
    expect(bad.status).toBe(401);
    expect(bad.headers.get("set-cookie")).toBeNull();

    const good = await login("correct horse battery");
    expect(good.status).toBe(200);
    const setCookie = good.headers.get("set-cookie") ?? "";
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/SameSite=Lax/);
    const cookie = setCookie.split(";")[0];

    const guarded = requireSession(new Request("https://app.example.com/api/x", { headers: { host: "app.example.com", cookie } }));
    expect(guarded).toMatchObject({ ok: true, user: "Hope" });

    const who = await (await GET(new Request("https://app.example.com/api/session", { headers: { cookie } }))).json();
    expect(who).toMatchObject({ authenticated: true, user: "Hope" });
    const anon = await (await GET(new Request("https://app.example.com/api/session"))).json();
    expect(anon).toMatchObject({ authenticated: false, configured: true });

    const out = await DELETE(new Request("https://app.example.com/api/session", { method: "DELETE", headers: { host: "app.example.com" } }));
    expect(out.headers.get("set-cookie")).toMatch(/Max-Age=0/);
  });

  it("refuses to log anyone in when APP_PASSWORD is missing, and rate-limits guessing", async () => {
    const { POST } = await import("../app/api/session/route");
    const { _resetLoginThrottle } = await import("@/lib/auth");
    _resetLoginThrottle();
    const attempt = (password: string) =>
      POST(new Request("https://app.example.com/api/session", {
        method: "POST",
        headers: { host: "app.example.com", "content-type": "application/json", "x-forwarded-for": "7.7.7.7" },
        body: JSON.stringify({ name: "Hope", password }),
      }));

    const pw = process.env.APP_PASSWORD;
    delete process.env.APP_PASSWORD;
    try {
      const res = await attempt("");
      expect(res.status).toBe(503);
      expect((await res.json()).error).toMatch(/APP_PASSWORD/);
    } finally {
      process.env.APP_PASSWORD = pw;
    }

    for (let i = 0; i < 8; i++) expect((await attempt(`guess-number-${i}`)).status).toBe(401);
    const locked = await attempt("correct horse battery");
    expect(locked.status).toBe(429);
  }, 15_000);
});
