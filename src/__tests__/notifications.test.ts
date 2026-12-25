import { describe, it, expect, vi, afterEach } from "vitest";
import { isValidNtfyTopic, sendNotifications, sendNtfyMessage } from "@/lib/notifications";

const alert = {
  restaurant: { id: "r1", name: "Test", resyVenueId: 1, resyUrl: "", advanceDays: 28 },
  newSlots: [{ id: "s1", venueId: 1, venueName: "Test", date: "2026-06-01", time: "19:00", dateTime: "2026-06-01 19:00", tableType: "Indoor", minParty: 2, maxParty: 4, configToken: "tok", resyUrl: "https://resy.com" }],
};

describe("notifications (network mocked)", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("sends nothing when there are no new slots or no enabled channel", async () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    expect(await sendNotifications({ ntfy: { enabled: true, topic: "t" } }, [])).toEqual({ sent: [], failed: [] });
    expect((await sendNotifications({ ntfy: { enabled: false, topic: "test" } }, [alert])).sent).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("posts to ntfy and reports success or failure truthfully", async () => {
    const fetchMock = vi.fn(async (_url: string) => new Response("ok", { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    expect(await sendNotifications({ ntfy: { enabled: true, topic: "my-topic" } }, [alert])).toEqual({ sent: ["ntfy"], failed: [] });
    expect(String(fetchMock.mock.calls[0][0])).toBe("https://ntfy.sh/my-topic");

    globalThis.fetch = vi.fn(async () => new Response("no", { status: 500 })) as unknown as typeof fetch;
    expect(await sendNotifications({ ntfy: { enabled: true, topic: "my-topic" } }, [alert])).toEqual({ sent: [], failed: ["ntfy"] });
  });

  it("refuses a malformed topic and an unsafe webhook without calling out", async () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    expect(isValidNtfyTopic("a/b")).toBe(false);
    expect(await sendNtfyMessage({ topic: "a/../b" }, { title: "x", body: "y" })).toBe(false);
    const res = await sendNotifications({ webhook: { enabled: true, url: "http://10.0.0.1/hook", type: "generic" } }, [alert]);
    expect(res.failed).toEqual(["webhook:generic"]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
