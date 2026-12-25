import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  SESSION_COOKIE,
  _resetLoginThrottle,
  clientIp,
  getAuthConfig,
  isSameOrigin,
  issueSessionToken,
  issueSyncToken,
  loginLockoutSeconds,
  openSecret,
  passwordMatches,
  recordLoginFailure,
  requireSession,
  requireSessionOrSyncToken,
  sanitizeUserName,
  sealSecret,
  signToken,
  userKey,
  verifyToken,
} from "@/lib/auth";

const GOOD_ENV = { APP_PASSWORD: "correct horse battery" } as unknown as NodeJS.ProcessEnv;

function okConfig(env: NodeJS.ProcessEnv = GOOD_ENV) {
  const c = getAuthConfig(env);
  if (!c.ok) throw new Error("expected ok config");
  return c;
}

describe("auth configuration fails closed", () => {
  it("is not ok without APP_PASSWORD and says what to set", () => {
    const c = getAuthConfig({} as NodeJS.ProcessEnv);
    expect(c.ok).toBe(false);
    if (!c.ok) expect(c.reason).toMatch(/APP_PASSWORD/);
  });

  it("rejects a short password", () => {
    expect(getAuthConfig({ APP_PASSWORD: "short" } as unknown as NodeJS.ProcessEnv).ok).toBe(false);
  });

  it("rejects the password that was published in the repository", () => {
    // Assembled from parts so the literal does not reappear in the tree.
    const leaked = ["garrett", "is", "the", "best"].join("");
    const c = getAuthConfig({ APP_PASSWORD: leaked } as unknown as NodeJS.ProcessEnv);
    expect(c.ok).toBe(false);
    if (!c.ok) expect(c.reason).toMatch(/published/);
  });

  it("derives different signing keys for different passwords, and honours SESSION_SECRET", () => {
    const a = okConfig();
    const b = okConfig({ APP_PASSWORD: "another long password" } as unknown as NodeJS.ProcessEnv);
    const c = okConfig({ APP_PASSWORD: "correct horse battery", SESSION_SECRET: "0123456789abcdef0123" } as unknown as NodeJS.ProcessEnv);
    expect(a.signingKey.equals(b.signingKey)).toBe(false);
    expect(a.signingKey.equals(c.signingKey)).toBe(false);
  });
});

describe("password comparison", () => {
  it("accepts only the exact password", () => {
    const c = okConfig();
    expect(passwordMatches("correct horse battery", c)).toBe(true);
    expect(passwordMatches("correct horse batterY", c)).toBe(false);
    expect(passwordMatches("", c)).toBe(false);
    expect(passwordMatches(undefined, c)).toBe(false);
    expect(passwordMatches({ length: 21 }, c)).toBe(false);
  });

  it("never matches when the server is not configured", () => {
    expect(passwordMatches("", getAuthConfig({} as NodeJS.ProcessEnv))).toBe(false);
  });
});

describe("signed tokens", () => {
  const c = okConfig();
  const now = 1_800_000_000;

  it("round-trips a valid token", () => {
    const t = signToken({ u: "Hope", exp: now + 60, s: "session" }, c.signingKey);
    expect(verifyToken(t, "session", c.signingKey, now)).toMatchObject({ u: "Hope" });
  });

  it("rejects expired, tampered, wrong-key, wrong-scope and malformed tokens", () => {
    const t = signToken({ u: "Hope", exp: now + 60, s: "session" }, c.signingKey);
    expect(verifyToken(t, "session", c.signingKey, now + 61)).toBeNull();
    expect(verifyToken(t, "sync:ot-cookies", c.signingKey, now)).toBeNull();
    const other = okConfig({ APP_PASSWORD: "another long password" } as unknown as NodeJS.ProcessEnv);
    expect(verifyToken(t, "session", other.signingKey, now)).toBeNull();

    const [v, body, sig] = t.split(".");
    const forged = Buffer.from(JSON.stringify({ u: "Garrett", exp: now + 9999, s: "session" })).toString("base64url");
    expect(verifyToken(`${v}.${forged}.${sig}`, "session", c.signingKey, now)).toBeNull();
    expect(verifyToken(`${v}.${body}.${sig.slice(0, -2)}AA`, "session", c.signingKey, now)).toBeNull();
    for (const bad of ["", "a.b", "v2.x.y", null, 42, "v1..", "x".repeat(5000)]) {
      expect(verifyToken(bad, "session", c.signingKey, now)).toBeNull();
    }
  });
});

describe("requireSession (the shared API guard)", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.APP_PASSWORD = "correct horse battery";
    delete process.env.SESSION_SECRET;
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  const req = (init: { cookie?: string; method?: string; origin?: string } = {}) =>
    new Request("https://app.example.com/api/thing", {
      method: init.method ?? "GET",
      headers: {
        host: "app.example.com",
        ...(init.cookie ? { cookie: init.cookie } : {}),
        ...(init.origin ? { origin: init.origin } : {}),
      },
    });

  it("answers 503 with a clear message when APP_PASSWORD is missing — even with a cookie", async () => {
    const token = issueSessionToken("Hope", okConfig());
    delete process.env.APP_PASSWORD;
    const g = requireSession(req({ cookie: `${SESSION_COOKIE}=${token}` }));
    expect(g.ok).toBe(false);
    if (!g.ok) {
      expect(g.response.status).toBe(503);
      expect((await g.response.json()).error).toMatch(/APP_PASSWORD/);
    }
  });

  it("answers 401 without a cookie or with a garbage cookie", () => {
    for (const cookie of [undefined, `${SESSION_COOKIE}=nope`, "other=1"]) {
      const g = requireSession(req({ cookie }));
      expect(g.ok).toBe(false);
      if (!g.ok) expect(g.response.status).toBe(401);
    }
  });

  it("accepts a valid session and exposes the user", () => {
    const token = issueSessionToken("Hope Y", okConfig());
    const g = requireSession(req({ cookie: `a=b; ${SESSION_COOKIE}=${token}; c=d` }));
    expect(g).toMatchObject({ ok: true, user: "Hope Y", userKey: "hope_y" });
  });

  it("rejects a session signed under a previous password", () => {
    const token = issueSessionToken("Hope", okConfig());
    process.env.APP_PASSWORD = "a brand new password";
    expect(requireSession(req({ cookie: `${SESSION_COOKIE}=${token}` })).ok).toBe(false);
  });

  it("does not accept a sync token as a session", () => {
    const { token } = issueSyncToken("Hope", "sync:ot-cookies", okConfig());
    expect(requireSession(req({ cookie: `${SESSION_COOKIE}=${token}` })).ok).toBe(false);
  });

  it("rejects cross-site state-changing requests even with a valid cookie", () => {
    const token = issueSessionToken("Hope", okConfig());
    const cookie = `${SESSION_COOKIE}=${token}`;
    const g = requireSession(req({ cookie, method: "POST", origin: "https://evil.example" }));
    expect(g.ok).toBe(false);
    if (!g.ok) expect(g.response.status).toBe(403);
    expect(requireSession(req({ cookie, method: "POST", origin: "https://app.example.com" })).ok).toBe(true);
    expect(requireSession(req({ cookie, method: "GET", origin: "https://evil.example" })).ok).toBe(true);
  });

  it("isSameOrigin honours the forwarded host set by a proxy", () => {
    const r = new Request("http://localhost:8080/api/x", {
      method: "POST",
      headers: { host: "localhost:8080", "x-forwarded-host": "app.up.railway.app", origin: "https://app.up.railway.app" },
    });
    expect(isSameOrigin(r)).toBe(true);
  });
});

describe("sync tokens (cross-origin cookie sync)", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.APP_PASSWORD = "correct horse battery";
  });
  afterEach(() => {
    process.env = { ...saved };
  });
  const crossOriginPost = () =>
    new Request("https://app.example.com/api/ot-cookies", {
      method: "POST",
      headers: { host: "app.example.com", origin: "https://www.opentable.com" },
    });

  it("lets a cross-origin request through with a valid sync token, as that user", () => {
    const { token, expiresAt } = issueSyncToken("Hope", "sync:ot-cookies", okConfig());
    expect(expiresAt - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(600);
    expect(requireSessionOrSyncToken(crossOriginPost(), token, "sync:ot-cookies")).toMatchObject({ ok: true, userKey: "hope" });
  });

  it("rejects a session token used as a sync token, and a bad token", () => {
    const session = issueSessionToken("Hope", okConfig());
    for (const t of [session, "garbage"]) {
      const g = requireSessionOrSyncToken(crossOriginPost(), t, "sync:ot-cookies");
      expect(g.ok).toBe(false);
      if (!g.ok) expect(g.response.status).toBe(401);
    }
  });

  it("without a token falls back to the normal guard (cross-origin → 403, no cookie → 401)", () => {
    const g = requireSessionOrSyncToken(crossOriginPost(), undefined, "sync:ot-cookies");
    expect(g.ok).toBe(false);
    if (!g.ok) expect(g.response.status).toBe(403);
  });
});

describe("secrets at rest", () => {
  const c = okConfig();
  it("round-trips and is not the plaintext", () => {
    const sealed = sealSecret("resy-token-abc", c);
    expect(sealed).not.toContain("resy-token-abc");
    expect(openSecret(sealed, c)).toBe("resy-token-abc");
    expect(sealSecret("resy-token-abc", c)).not.toBe(sealed); // random IV
  });
  it("cannot be opened with another key or after tampering", () => {
    const sealed = sealSecret("resy-token-abc", c);
    const other = okConfig({ APP_PASSWORD: "another long password" } as unknown as NodeJS.ProcessEnv);
    expect(openSecret(sealed, other)).toBeNull();
    const parts = sealed.split(".");
    parts[3] = Buffer.from("tampered").toString("base64url");
    expect(openSecret(parts.join("."), c)).toBeNull();
    expect(openSecret("plain-old-token", c)).toBeNull();
  });
});

describe("names and throttling", () => {
  it("sanitises user names", () => {
    expect(sanitizeUserName("  Hope   Yeats ")).toBe("Hope Yeats");
    expect(sanitizeUserName("Zoë")).toBe("Zoë");
    expect(sanitizeUserName("")).toBeNull();
    expect(sanitizeUserName("<script>")).toBeNull();
    expect(sanitizeUserName("x".repeat(41))).toBeNull();
    expect(sanitizeUserName(7)).toBeNull();
    expect(userKey("Hope Yeats")).toBe("hope_yeats");
  });

  it("does not trust a client-supplied X-Forwarded-For entry for throttling", () => {
    const withHeaders = (h: Record<string, string>) => new Request("https://app.example.com/", { headers: h });
    // The edge appends the real address last; the first entry is whatever the caller typed.
    expect(clientIp(withHeaders({ "x-forwarded-for": "1.1.1.1, 203.0.113.9" }))).toBe("203.0.113.9");
    expect(clientIp(withHeaders({ "x-forwarded-for": "6.6.6.6, 1.1.1.1, 203.0.113.9" }))).toBe("203.0.113.9");
    expect(clientIp(withHeaders({ "x-real-ip": "203.0.113.9", "x-forwarded-for": "1.1.1.1" }))).toBe("203.0.113.9");
    expect(clientIp(withHeaders({}))).toBe("unknown");
  });

  it("has a global backstop when failures are spread across many addresses", () => {
    _resetLoginThrottle();
    const t0 = 5_000_000;
    for (let i = 0; i < 150; i++) recordLoginFailure(`10.0.${Math.floor(i / 250)}.${i % 250}`, t0);
    expect(loginLockoutSeconds("198.51.100.77", t0 + 1000)).toBeGreaterThan(0);
    expect(loginLockoutSeconds("198.51.100.77", t0 + 11 * 60 * 1000)).toBe(0);
    _resetLoginThrottle();
  });

  it("locks out after repeated failures and recovers after the window", () => {
    _resetLoginThrottle();
    const t0 = 1_000_000;
    for (let i = 0; i < 8; i++) recordLoginFailure("1.2.3.4", t0);
    expect(loginLockoutSeconds("1.2.3.4", t0 + 1000)).toBeGreaterThan(0);
    expect(loginLockoutSeconds("5.6.7.8", t0 + 1000)).toBe(0);
    expect(loginLockoutSeconds("1.2.3.4", t0 + 11 * 60 * 1000)).toBe(0);
  });
});
