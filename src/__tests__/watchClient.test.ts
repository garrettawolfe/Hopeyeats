import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiFetch = vi.fn();
vi.mock("@/lib/clientApi", () => ({ apiFetch: (...a: unknown[]) => apiFetch(...a) }));

const ok = (body: unknown = { enabled: true }) => new Response(JSON.stringify(body), { status: 200 });
const down = () => new Response(JSON.stringify({ error: "storage down" }), { status: 502 });
const sent = () => apiFetch.mock.calls.map(([, init]) => JSON.parse((init as { body: string }).body));

let client: typeof import("@/lib/watchClient");
beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  apiFetch.mockReset();
  client = await import("@/lib/watchClient");
});
afterEach(() => vi.useRealTimers());

describe("saving alert settings from the browser", () => {
  it("retries, and tells the person once if it never arrives, even if no page was showing", async () => {
    apiFetch.mockImplementation(async () => down());
    const done = client.saveChange({ partySize: 3 });
    await vi.runAllTimersAsync();
    expect((await done)?.error).toBe("storage down");
    expect(apiFetch).toHaveBeenCalledTimes(4);
    expect(apiFetch.mock.calls[0][1]).toMatchObject({ method: "PATCH", keepalive: true });
    const show = vi.fn();
    client.onWatchProblem(show);
    expect(show).toHaveBeenCalledTimes(1);
    expect(show.mock.calls[0][0]).toMatch(/previous settings/);
  });

  it("an old value being retried never lands on a newer one", async () => {
    apiFetch.mockImplementationOnce(async () => down()).mockImplementation(async () => ok());
    const first = client.saveChange({ partySize: 3, addRestaurants: ["lilia"] });
    await vi.advanceTimersByTimeAsync(100);
    const second = client.saveChange({ partySize: 4 });
    await vi.runAllTimersAsync();
    expect(await first).toBeNull();
    expect((await second)?.error).toBeUndefined();
    expect(sent()).toEqual([{ partySize: 3, addRestaurants: ["lilia"] }, { partySize: 4, addRestaurants: ["lilia"] }]);
  });

  it("marks status reads that overlap a write as out of date", async () => {
    let answer!: (r: Response) => void;
    apiFetch.mockImplementation(() => new Promise<Response>((r) => { answer = r; }));
    const before = client.writeMark();
    const write = client.patchWatchNow({ stopBooking: true });
    expect(client.writesPending()).toBe(true);
    expect(client.writeMark()).not.toBe(before);
    answer(ok());
    await write;
    expect(client.writesPending()).toBe(false);
    expect(client.writeMark()).not.toBe(before);
  });
});
