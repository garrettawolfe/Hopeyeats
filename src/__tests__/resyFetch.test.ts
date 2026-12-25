import { afterEach, describe, expect, it, vi } from "vitest";
import { resyFetch, resyRelay } from "@/lib/resyFetch";

const saved = { ...process.env };
afterEach(() => {
  vi.unstubAllGlobals();
  process.env = { ...saved };
});
const viaWorker = () => Object.assign(process.env, { RESY_VIA_WORKER: "1", RESY_RELAY_URL: "https://w.example.dev/", RESY_RELAY_SECRET: "s3cret" });

describe("resyFetch", () => {
  it("goes straight to Resy unless the switch, URL and secret are all set", async () => {
    expect(resyRelay({ RESY_RELAY_URL: "https://w.example.dev", RESY_RELAY_SECRET: "s" } as unknown as NodeJS.ProcessEnv)).toBeNull();
    expect(resyRelay({ RESY_VIA_WORKER: "1", RESY_RELAY_URL: "http://w.example.dev", RESY_RELAY_SECRET: "s" } as unknown as NodeJS.ProcessEnv)).toBeNull();
    const direct = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", direct);
    await resyFetch("https://api.resy.com/2/user", { headers: { A: "b" } });
    expect(direct).toHaveBeenCalledWith("https://api.resy.com/2/user", { headers: { A: "b" } });
  });

  it("hands the request to the Worker and returns Resy's status, body and cookies", async () => {
    viaWorker();
    const worker = vi.fn(async () => new Response("", {
      status: 500,
      headers: { "x-resy-relay": "upstream", "x-resy-set-cookie": JSON.stringify(["a=1; Max-Age=5", "b=2"]) },
    }));
    vi.stubGlobal("fetch", worker);
    const signal = AbortSignal.timeout(5000);
    const res = await resyFetch("https://api.resy.com/3/details", { method: "post", headers: { "X-Resy-Auth-Token": "tok" }, body: '{"x":1}', signal });
    expect(res.status).toBe(500);
    expect(res.headers.getSetCookie()).toEqual(["a=1; Max-Age=5", "b=2"]);
    const [url, init] = worker.mock.calls[0] as unknown as [string, RequestInit & { headers: Record<string, string> }];
    expect(url).toBe("https://w.example.dev/fetch");
    expect(init.headers["X-API-Key"]).toBe("s3cret");
    expect(init.signal).toBe(signal);
    expect(JSON.parse(init.body as string)).toEqual({ url: "https://api.resy.com/3/details", method: "POST", headers: { "x-resy-auth-token": "tok" }, body: '{"x":1}' });
  });

  it("treats a Worker failure as a failed request, never as an answer from Resy", async () => {
    viaWorker();
    for (const status of [401, 404, 502, 200]) {
      vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status })));
      await expect(resyFetch("https://api.resy.com/3/book", { method: "POST", body: "x" })).rejects.toThrow(/Worker/);
    }
  });
});
