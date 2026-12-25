import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { FakeKV } from "./helpers/fakeKv";
import { setRedisForTests } from "@/lib/redis";
import { getAuthConfig, issueSessionToken, openSecret, SESSION_COOKIE } from "@/lib/auth";
import {
  _resetSnipeStoreState,
  claimSnipeRun,
  cleanupSnipes,
  getSnipe,
  listSnipes,
  removeSnipe,
  saveSnipe,
  toPublicSnipe,
  updateSnipe,
  type StoredSnipe,
} from "@/lib/snipeStore";
import { validateSnipeRequest } from "@/lib/snipeValidation";

// ── Network boundaries are mocked: nothing here talks to Resy, QStash or Redis. ──
const publishJSON = vi.fn();
const deleteMessage = vi.fn();
let qstashConfigured = true;
let signatureValid = true;
vi.mock("@/lib/qstash", () => ({
  getQStashClient: () => (qstashConfigured ? { publishJSON, messages: { delete: deleteMessage } } : null),
  verifyQStashSignature: async () => signatureValid,
}));

const validateResyToken = vi.fn();
const bookReservation = vi.fn();
const getSlotDetails = vi.fn();
const lookupExistingReservations = vi.fn();
vi.mock("@/lib/resyBooking", async (orig) => ({
  ...(await orig<typeof import("@/lib/resyBooking")>()),
  validateResyToken: (...a: unknown[]) => validateResyToken(...a),
  bookReservation: (...a: unknown[]) => bookReservation(...a),
  getSlotDetails: (...a: unknown[]) => getSlotDetails(...a),
  lookupExistingReservations: (...a: unknown[]) => lookupExistingReservations(...a),
  invalidateReservationCache: () => {},
}));

const findAvailabilityDetailed = vi.fn();
vi.mock("@/lib/resyApi", async (orig) => ({
  ...(await orig<typeof import("@/lib/resyApi")>()),
  findAvailabilityDetailed: (...a: unknown[]) => findAvailabilityDetailed(...a),
  warmUpImperva: async () => {},
}));

const sendNtfyMessage = vi.fn(async () => true);
vi.mock("@/lib/notifications", async (orig) => ({
  ...(await orig<typeof import("@/lib/notifications")>()),
  sendNtfyMessage: (...a: unknown[]) => sendNtfyMessage(...(a as [])),
}));

const saved = { ...process.env };
let kv: FakeKV;

function cookieFor(user: string): string {
  const cfg = getAuthConfig();
  if (!cfg.ok) throw new Error("auth not configured in test");
  return `${SESSION_COOKIE}=${issueSessionToken(user, cfg)}`;
}

function apiRequest(method: string, user: string | null, body?: unknown, query = ""): Request {
  return new Request(`https://app.example.com/api/scheduled-snipes${query}`, {
    method,
    headers: {
      host: "app.example.com",
      origin: "https://app.example.com",
      ...(user ? { cookie: cookieFor(user) } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

function tomorrowPlus(days: number): string {
  const d = new Date(Date.now() + (days + 1) * 86_400_000);
  return d.toISOString().slice(0, 10);
}

const validBody = () => ({
  restaurantIds: ["lilia"],
  dates: [tomorrowPlus(20)],
  preferredTimes: ["19:00", "19:30"],
  timeRadius: 30,
  snipeWindowSeconds: 60,
  partySize: 2,
  dropTime: "10:00",
  authToken: "resy-secret-token-123",
  ntfyTopic: "my-private-topic",
});

beforeEach(() => {
  kv = new FakeKV();
  setRedisForTests(kv);
  _resetSnipeStoreState();
  process.env.APP_PASSWORD = "correct horse battery";
  process.env.APP_URL = "https://eats.example.com";
  (process.env as Record<string, string>).NODE_ENV = "production";
  qstashConfigured = true;
  signatureValid = true;
  publishJSON.mockReset().mockResolvedValue({ messageId: "msg_1" });
  deleteMessage.mockReset().mockResolvedValue(undefined);
  validateResyToken.mockReset().mockResolvedValue({ authToken: "resy-secret-token-123", paymentMethodId: 42, firstName: "H", lastName: "Y", email: "", accountId: "id:1" });
  bookReservation.mockReset().mockResolvedValue({ success: true, reservationId: "R1" });
  getSlotDetails.mockReset().mockResolvedValue({ bookToken: "bt" });
  lookupExistingReservations.mockReset().mockResolvedValue({ reservations: [], known: true });
  findAvailabilityDetailed.mockReset();
  sendNtfyMessage.mockClear();
});

afterEach(() => {
  setRedisForTests(null);
  process.env = { ...saved };
});

function stored(id: string, patch: Partial<StoredSnipe> = {}): StoredSnipe {
  return {
    id, owner: "hope", restaurantIds: ["lilia"], restaurantNames: ["Lilia"], dates: ["2026-02-13"],
    preferredTimes: ["19:00"], timeRadius: 30, snipeWindowSeconds: 30, partySize: 2, dropTime: "10:00",
    dropAt: new Date(Date.now() + 40_000).toISOString(), sealedAuthToken: "s1.x.y.z", status: "waiting",
    createdAt: new Date().toISOString(), ...patch,
  };
}

describe("snipe store", () => {
  it("keeps every snipe when many are created at the same time (no lost updates)", async () => {
    await Promise.all(Array.from({ length: 12 }, (_, i) => saveSnipe(stored(`sn_${i}`))));
    expect((await listSnipes()).map((s) => s.id).sort()).toHaveLength(12);
  });

  it("concurrent updates to different snipes and a delete do not clobber each other", async () => {
    await Promise.all([saveSnipe(stored("a")), saveSnipe(stored("b")), saveSnipe(stored("c"))]);
    await Promise.all([
      updateSnipe("a", { status: "running" }),
      updateSnipe("b", { status: "failed", result: "x" }),
      removeSnipe("c"),
    ]);
    expect((await getSnipe("a"))?.status).toBe("running");
    expect((await getSnipe("b"))?.result).toBe("x");
    expect(await getSnipe("c")).toBeNull();
  });

  it("does not resurrect a cancelled snipe on a late update", async () => {
    await saveSnipe(stored("a"));
    await removeSnipe("a");
    expect(await updateSnipe("a", { status: "completed" })).toBe(false);
    expect(await getSnipe("a")).toBeNull();
  });

  it("lets exactly one caller claim a run", async () => {
    const results = await Promise.all(Array.from({ length: 6 }, () => claimSnipeRun("sn_x")));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await claimSnipeRun("sn_y")).toBe(true);
  });

  it("lists only the owner's snipes when asked, and the public view carries no secrets", async () => {
    await saveSnipe(stored("a", { owner: "hope", ntfy: { topic: "secret-topic" }, qstashMessageId: "m" }));
    await saveSnipe(stored("b", { owner: "garrett" }));
    expect((await listSnipes("hope")).map((s) => s.id)).toEqual(["a"]);
    const pub = toPublicSnipe((await getSnipe("a"))!);
    const json = JSON.stringify(pub);
    expect(json).not.toContain("s1.x.y.z");
    expect(json).not.toContain("secret-topic");
    expect(Object.keys(pub)).not.toContain("sealedAuthToken");
    expect(Object.keys(pub)).not.toContain("owner");
    expect(pub).toMatchObject({ notifies: true, qstashScheduled: true });
  });

  it("drops the legacy plaintext list on first read", async () => {
    kv.strings.set("wolfepack:scheduled_snipes", [{ id: "old", authToken: "plain", notificationConfig: { email: { gmailAppPassword: "pw" } } }]);
    await listSnipes();
    expect(kv.strings.has("wolfepack:scheduled_snipes")).toBe(false);
  });

  it("cleanup removes old finished snipes and fails ones stuck long after their drop", async () => {
    const now = Date.now();
    await saveSnipe(stored("old", { status: "failed", dropAt: new Date(now - 8 * 86_400_000).toISOString() }));
    await saveSnipe(stored("stuck", { status: "running", dropAt: new Date(now - 3_600_000).toISOString() }));
    await saveSnipe(stored("fresh"));
    await cleanupSnipes(now);
    expect(await getSnipe("old")).toBeNull();
    expect((await getSnipe("stuck"))?.status).toBe("failed");
    expect((await getSnipe("fresh"))?.status).toBe("waiting");
  });
});

describe("validateSnipeRequest", () => {
  const now = new Date("2026-01-10T15:00:00Z");
  const base = { restaurantIds: ["lilia"], dates: ["2026-02-13"], preferredTimes: ["19:00"], dropTime: "10:00" };
  it("accepts a normal request and applies defaults", () => {
    const v = validateSnipeRequest(base, now);
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.value).toMatchObject({ timeRadius: 30, snipeWindowSeconds: 60, partySize: 2 });
  });
  it("rejects missing times, past dates, unknown restaurants, bad drop times and oversized requests", () => {
    const bad: Array<[string, unknown]> = [
      ["no times", { ...base, preferredTimes: [] }],
      ["past date", { ...base, dates: ["2026-01-09"] }],
      ["impossible date", { ...base, dates: ["2026-02-31"] }],
      ["unknown restaurant", { ...base, restaurantIds: ["not-a-restaurant"] }],
      ["non-resy restaurant", { ...base, restaurantIds: ["don-angie"] }],
      ["bad drop time", { ...base, dropTime: "10am" }],
      ["bad time", { ...base, preferredTimes: ["7pm"] }],
      ["window too long", { ...base, snipeWindowSeconds: 3600 }],
      ["party size", { ...base, partySize: 0 }],
      ["too many dates", { ...base, dates: Array.from({ length: 9 }, (_, i) => `2026-03-${String(i + 1).padStart(2, "0")}`) }],
      ["not an object", "x"],
    ];
    for (const [label, body] of bad) expect(validateSnipeRequest(body, now).ok, label).toBe(false);
  });
});

describe("POST /api/scheduled-snipes", () => {
  it("rejects anonymous callers", async () => {
    const { POST, GET, DELETE } = await import("../app/api/scheduled-snipes/route");
    expect((await POST(apiRequest("POST", null, validBody()))).status).toBe(401);
    expect((await GET(apiRequest("GET", null))).status).toBe(401);
    expect((await DELETE(apiRequest("DELETE", null, undefined, "?id=x"))).status).toBe(401);
    expect(publishJSON).not.toHaveBeenCalled();
  });

  it("schedules to the real public URL, with only the snipe id in the payload and no retries", async () => {
    const { POST } = await import("../app/api/scheduled-snipes/route");
    const res = await POST(apiRequest("POST", "Hope", validBody()));
    expect(res.status).toBe(200);
    expect(publishJSON).toHaveBeenCalledTimes(1);
    const arg = publishJSON.mock.calls[0][0];
    expect(arg.url).toBe("https://eats.example.com/api/cron/snipe-scheduler");
    expect(arg.retries).toBe(0);
    expect(Object.keys(arg.body)).toEqual(["snipeId"]);
    expect(JSON.stringify(arg)).not.toContain("resy-secret-token-123");
    expect(arg.deduplicationId).toBe(arg.body.snipeId);

    // Fires shortly before the drop, and the drop is the next 10:00 in New York.
    const record = (await listSnipes())[0];
    const dropSeconds = Math.floor(new Date(record.dropAt).getTime() / 1000);
    expect(dropSeconds - arg.notBefore).toBe(45);
    const ny = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(record.dropAt));
    expect(ny).toBe("10:00");
    expect(new Date(record.dropAt).getTime()).toBeGreaterThan(Date.now());
    expect(new Date(record.dropAt).getTime() - Date.now()).toBeLessThanOrEqual(25 * 3_600_000);
  });

  it("stores the Resy token encrypted, and never returns it or the ntfy topic", async () => {
    const { POST, GET } = await import("../app/api/scheduled-snipes/route");
    const created = await (await POST(apiRequest("POST", "Hope", validBody()))).text();
    const listed = await (await GET(apiRequest("GET", "Hope"))).text();
    const atRest = JSON.stringify([...kv.hashes.values()].map((h) => [...h.values()]));
    for (const text of [created, listed, atRest]) expect(text).not.toContain("resy-secret-token-123");
    for (const text of [created, listed]) {
      expect(text).not.toContain("my-private-topic");
      expect(text).not.toContain("sealedAuthToken");
    }
    const record = (await listSnipes())[0];
    expect(openSecret(record.sealedAuthToken)).toBe("resy-secret-token-123");
    expect(JSON.parse(listed).snipes).toHaveLength(1);
  });

  it("fails loudly and stores nothing when the public URL is unknown in production", async () => {
    delete process.env.APP_URL;
    delete process.env.RAILWAY_PUBLIC_DOMAIN;
    const { POST, GET } = await import("../app/api/scheduled-snipes/route");
    const res = await POST(apiRequest("POST", "Hope", validBody()));
    expect(res.status).toBe(503);
    expect((await res.json()).error).toMatch(/APP_URL/);
    expect(publishJSON).not.toHaveBeenCalled();
    expect(await listSnipes()).toHaveLength(0);
    const status = await (await GET(apiRequest("GET", "Hope"))).json();
    expect(status.schedulingAvailable).toBe(false);
    expect(status.warning).toMatch(/APP_URL/);
  });

  it("uses RAILWAY_PUBLIC_DOMAIN when APP_URL is not set", async () => {
    delete process.env.APP_URL;
    process.env.RAILWAY_PUBLIC_DOMAIN = "hopeyeats-production.up.railway.app";
    const { POST } = await import("../app/api/scheduled-snipes/route");
    expect((await POST(apiRequest("POST", "Hope", validBody()))).status).toBe(200);
    expect(publishJSON.mock.calls[0][0].url).toBe("https://hopeyeats-production.up.railway.app/api/cron/snipe-scheduler");
  });

  it("stores nothing when QStash is not configured or the publish fails", async () => {
    const { POST } = await import("../app/api/scheduled-snipes/route");
    qstashConfigured = false;
    expect((await POST(apiRequest("POST", "Hope", validBody()))).status).toBe(503);
    expect(await listSnipes()).toHaveLength(0);

    qstashConfigured = true;
    publishJSON.mockRejectedValueOnce(new Error("qstash down"));
    expect((await POST(apiRequest("POST", "Hope", validBody()))).status).toBe(502);
    expect(await listSnipes()).toHaveLength(0);
  });

  it("refuses a dead Resy login or an account with no card, before scheduling anything", async () => {
    const { POST } = await import("../app/api/scheduled-snipes/route");
    validateResyToken.mockResolvedValueOnce({ error: "expired", invalid: true });
    expect((await POST(apiRequest("POST", "Hope", validBody()))).status).toBe(400);
    validateResyToken.mockResolvedValueOnce({ authToken: "t", paymentMethodId: null, firstName: "", lastName: "", email: "", accountId: "id:1" });
    expect((await POST(apiRequest("POST", "Hope", validBody()))).status).toBe(400);
    expect(publishJSON).not.toHaveBeenCalled();
  });

  it("only lets the owner see and cancel a snipe; cancelling removes the record and the QStash message", async () => {
    const { POST, GET, DELETE } = await import("../app/api/scheduled-snipes/route");
    const { snipe } = await (await POST(apiRequest("POST", "Hope", validBody()))).json();
    expect((await (await GET(apiRequest("GET", "Garrett"))).json()).snipes).toHaveLength(0);
    expect((await DELETE(apiRequest("DELETE", "Garrett", undefined, `?id=${snipe.id}`))).status).toBe(404);
    expect(await getSnipe(snipe.id)).not.toBeNull();

    expect((await DELETE(apiRequest("DELETE", "Hope", undefined, `?id=${snipe.id}`))).status).toBe(200);
    expect(await getSnipe(snipe.id)).toBeNull();
    expect(deleteMessage).toHaveBeenCalledWith("msg_1");
  });
});

describe("timer test", () => {
  const as = (user: string, method: string, query = "") =>
    new Request(`https://eats.example.com/api/timer-test${query}`, { method, headers: { host: "eats.example.com", cookie: cookieFor(user) } });
  const callback = async (body: unknown) => {
    const { POST } = await import("../app/api/cron/snipe-scheduler/route");
    return POST(new Request("https://eats.example.com/api/cron/snipe-scheduler", { method: "POST", body: JSON.stringify(body) }));
  };

  it("uses the same callback as a snipe, reports arrival once, only to its owner, and books nothing", async () => {
    const route = await import("../app/api/timer-test/route");
    const { id } = await (await route.POST(as("hope", "POST"))).json();
    const sent = publishJSON.mock.calls[0][0];
    expect(sent).toMatchObject({ url: "https://eats.example.com/api/cron/snipe-scheduler", body: { timerTestId: id }, retries: 0 });
    expect(await (await route.GET(as("hope", "GET", `?id=${id}`))).json()).toMatchObject({ arrived: false });

    signatureValid = false;
    expect((await callback(sent.body)).status).toBe(401);
    signatureValid = true;
    expect(await (await callback(sent.body)).json()).toEqual({ timerTest: true });
    expect(await (await callback(sent.body)).json()).toEqual({ timerTest: false });
    expect(await (await route.GET(as("hope", "GET", `?id=${id}`))).json()).toMatchObject({ arrived: true, lateMs: expect.any(Number) });
    expect((await route.GET(as("someone", "GET", `?id=${id}`))).status).toBe(404);
    expect(bookReservation).not.toHaveBeenCalled();
    expect(validateResyToken).not.toHaveBeenCalled();
  });

  it("says so when the scheduler refuses", async () => {
    publishJSON.mockRejectedValueOnce(new Error("bad token"));
    const route = await import("../app/api/timer-test/route");
    const res = await route.POST(as("hope", "POST"));
    expect(res.status).toBe(502);
    expect((await res.json()).error).toMatch(/would not fire/);
  });
});

describe("POST /api/cron/snipe-scheduler", () => {
  const cronRequest = (body: unknown) =>
    new Request("https://eats.example.com/api/cron/snipe-scheduler", {
      method: "POST",
      headers: { "content-type": "application/json", "upstash-signature": "sig" },
      body: JSON.stringify(body),
    });

  async function scheduleOne(dropInMs: number): Promise<string> {
    const { POST } = await import("../app/api/scheduled-snipes/route");
    const { snipe } = await (await POST(apiRequest("POST", "Hope", { ...validBody(), snipeWindowSeconds: 10 }))).json();
    // Pull the drop close so the test does not wait for tomorrow morning.
    await updateSnipe(snipe.id, { dropAt: new Date(Date.now() + dropInMs).toISOString(), dates: validBody().dates });
    return snipe.id;
  }

  const slotResult = (date: string, time: string) => ({
    ok: true as const,
    data: { results: { venues: [{ venue: { id: { resy: 418 }, name: "Lilia" }, slots: [{ date: { start: `${date} ${time}:00`, end: "" }, config: { id: 1, token: `cfg-${time}`, type: "Dining Room" }, size: { min: 2, max: 2 } }] }] } },
  });

  it("rejects an unsigned request without touching anything", async () => {
    const id = await scheduleOne(1600);
    signatureValid = false;
    const { POST } = await import("../app/api/cron/snipe-scheduler/route");
    const res = await POST(cronRequest({ snipeId: id }));
    expect(res.status).toBe(401);
    expect((await getSnipe(id))?.status).toBe("waiting");
    expect(bookReservation).not.toHaveBeenCalled();
  });

  it("books once; a duplicate delivery of the same job does nothing", async () => {
    const id = await scheduleOne(1600);
    const date = validBody().dates[0];
    findAvailabilityDetailed.mockResolvedValue(slotResult(date, "19:00"));
    const { POST } = await import("../app/api/cron/snipe-scheduler/route");

    const [first, second] = await Promise.all([POST(cronRequest({ snipeId: id })), POST(cronRequest({ snipeId: id }))]);
    const bodies = [await first.json(), await second.json()];
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(bodies.filter((b) => b.booked === true)).toHaveLength(1);
    expect(bodies.filter((b) => b.skipped)).toHaveLength(1);
    expect(bookReservation).toHaveBeenCalledTimes(1);
    // The decrypted token, not the sealed one, reaches Resy.
    expect(bookReservation.mock.calls[0][0]).toBe("resy-secret-token-123");
    expect(bookReservation.mock.calls[0][2]).toBe(42);

    const done = await getSnipe(id);
    expect(done?.status).toBe("completed");
    expect(done?.result).toMatch(/Booked Lilia/);
    expect(sendNtfyMessage).toHaveBeenCalledTimes(1);

    // A third, later delivery is also a no-op.
    const third = await (await POST(cronRequest({ snipeId: id }))).json();
    expect(third.skipped).toBeTruthy();
    expect(bookReservation).toHaveBeenCalledTimes(1);
  }, 20_000);

  it("does nothing for a cancelled snipe", async () => {
    const id = await scheduleOne(1600);
    await removeSnipe(id);
    const { POST } = await import("../app/api/cron/snipe-scheduler/route");
    const res = await POST(cronRequest({ snipeId: id }));
    expect(res.status).toBe(200);
    expect((await res.json()).skipped).toMatch(/cancelled/);
    expect(findAvailabilityDetailed).not.toHaveBeenCalled();
  });

  it("refuses to book blind when fired long after the drop", async () => {
    const id = await scheduleOne(-10 * 60_000);
    findAvailabilityDetailed.mockResolvedValue(slotResult(validBody().dates[0], "19:00"));
    const { POST } = await import("../app/api/cron/snipe-scheduler/route");
    const res = await (await POST(cronRequest({ snipeId: id }))).json();
    expect(res.booked).toBe(false);
    expect(bookReservation).not.toHaveBeenCalled();
    expect((await getSnipe(id))?.result).toMatch(/after the drop/);
  });

  it("records an honest failure when the saved login no longer works", async () => {
    const id = await scheduleOne(1600);
    validateResyToken.mockResolvedValue({ error: "expired", invalid: true });
    const { POST } = await import("../app/api/cron/snipe-scheduler/route");
    await POST(cronRequest({ snipeId: id }));
    const s = await getSnipe(id);
    expect(s?.status).toBe("failed");
    expect(s?.result).toMatch(/Reconnect Resy/);
    expect(bookReservation).not.toHaveBeenCalled();
  });

  it("a transient failure to confirm the login is not reported as an expired login, and nothing is booked", async () => {
    const id = await scheduleOne(300);
    validateResyToken.mockResolvedValue({ error: "HTTP 403", invalid: false });
    const { POST } = await import("../app/api/cron/snipe-scheduler/route");
    await POST(cronRequest({ snipeId: id }));
    const s = await getSnipe(id);
    expect(s?.status).toBe("failed");
    expect(s?.result).toMatch(/could not confirm the Resy login/);
    expect(s?.result).not.toMatch(/expired/);
    expect(bookReservation).not.toHaveBeenCalled();
  }, 20_000);

  it("does not run when the account's reservations cannot be read", async () => {
    const id = await scheduleOne(200);
    lookupExistingReservations.mockResolvedValue({ reservations: [], known: false });
    findAvailabilityDetailed.mockResolvedValue(slotResult(validBody().dates[0], "19:00"));
    const { POST } = await import("../app/api/cron/snipe-scheduler/route");
    await POST(cronRequest({ snipeId: id }));
    expect(bookReservation).not.toHaveBeenCalled();
    expect((await getSnipe(id))?.result).toMatch(/could not be read/);
  }, 20_000);

  it("two snipes for the same account and evening cannot both book", async () => {
    const a = await scheduleOne(1200);
    const b = await scheduleOne(1200);
    findAvailabilityDetailed.mockResolvedValue(slotResult(validBody().dates[0], "19:00"));
    // Each run sees an empty reservation list (the other has not finished yet).
    bookReservation.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 300));
      return { success: true, reservationId: "R" };
    });
    const { POST } = await import("../app/api/cron/snipe-scheduler/route");
    await Promise.all([POST(cronRequest({ snipeId: a })), POST(cronRequest({ snipeId: b }))]);
    expect(bookReservation).toHaveBeenCalledTimes(1);
    const results = [(await getSnipe(a))?.status, (await getSnipe(b))?.status].sort();
    expect(results).toEqual(["completed", "failed"]);
  }, 20_000);

  it("records a block as a block when Resy refuses every check", async () => {
    const id = await scheduleOne(100);
    await updateSnipe(id, { snipeWindowSeconds: 2 });
    findAvailabilityDetailed.mockResolvedValue({ ok: false, reason: "blocked", status: 403 });
    const { POST } = await import("../app/api/cron/snipe-scheduler/route");
    await POST(cronRequest({ snipeId: id }));
    const s = await getSnipe(id);
    expect(s?.status).toBe("failed");
    expect(s?.result).toMatch(/bot protection/);
    expect(bookReservation).not.toHaveBeenCalled();
  }, 20_000);
});
