import { describe, it, expect } from "vitest";
import { AppUrlError, getPublicAppUrl, isSafeOutboundUrl } from "@/lib/appUrl";

const env = (e: Record<string, string>) => e as unknown as NodeJS.ProcessEnv;

describe("getPublicAppUrl", () => {
  it("prefers APP_URL, then RAILWAY_PUBLIC_DOMAIN", () => {
    expect(getPublicAppUrl(env({ NODE_ENV: "production", APP_URL: "https://eats.example.com/", RAILWAY_PUBLIC_DOMAIN: "x.up.railway.app" }))).toBe("https://eats.example.com");
    expect(getPublicAppUrl(env({ NODE_ENV: "production", RAILWAY_PUBLIC_DOMAIN: "hopeyeats-production.up.railway.app" }))).toBe("https://hopeyeats-production.up.railway.app");
    expect(getPublicAppUrl(env({ NODE_ENV: "production", APP_URL: "eats.example.com/some/path" }))).toBe("https://eats.example.com");
  });

  it("throws in production rather than falling back to localhost", () => {
    expect(() => getPublicAppUrl(env({ NODE_ENV: "production" }))).toThrow(AppUrlError);
    expect(() => getPublicAppUrl(env({ NODE_ENV: "production" }))).toThrow(/APP_URL/);
    // The old code read these; they must not quietly resolve to anything now.
    expect(() => getPublicAppUrl(env({ NODE_ENV: "production", NEXT_PUBLIC_APP_URL: "", VERCEL_URL: "" }))).toThrow(AppUrlError);
  });

  it("refuses a localhost APP_URL in production", () => {
    expect(() => getPublicAppUrl(env({ NODE_ENV: "production", APP_URL: "http://localhost:3000" }))).toThrow(/cannot reach/);
    expect(() => getPublicAppUrl(env({ NODE_ENV: "production", APP_URL: "not a url at all" }))).toThrow(AppUrlError);
  });

  it("uses localhost only outside production", () => {
    expect(getPublicAppUrl(env({ NODE_ENV: "development" }))).toBe("http://localhost:3000");
    expect(getPublicAppUrl(env({ NODE_ENV: "test", PORT: "4010" }))).toBe("http://localhost:4010");
  });
});

describe("isSafeOutboundUrl", () => {
  it("allows public https and nothing else", () => {
    expect(isSafeOutboundUrl("https://discord.com/api/webhooks/1/abc")).toBe(true);
    expect(isSafeOutboundUrl("https://ntfy.sh")).toBe(true);
    for (const bad of [
      "http://discord.com/x", "https://localhost/x", "https://127.0.0.1/x", "https://10.0.0.5/x", "https://192.168.1.1/x",
      "https://172.16.0.1/", "https://169.254.169.254/latest/meta-data", "https://redis.railway.internal/", "https://[::1]/",
      "file:///etc/passwd", "javascript:alert(1)", "", null, 5,
    ]) {
      expect(isSafeOutboundUrl(bad), String(bad)).toBe(false);
    }
  });
});
