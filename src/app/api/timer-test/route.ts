import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { getPublicAppUrl } from "@/lib/appUrl";
import { requireSession } from "@/lib/auth";
import { getQStashClient } from "@/lib/qstash";
import { isRedisConfigured } from "@/lib/redis";
import { getTimerTest, saveTimerTest, TIMER_TEST_DELAY_SECONDS } from "@/lib/timerTest";

/** POST /api/timer-test — ask the scheduler to call this server back shortly. Returns { id, dueAt }. */
export async function POST(request: Request) {
  const session = requireSession(request);
  if (!session.ok) return session.response;
  const qstash = getQStashClient();
  if (!isRedisConfigured() || !qstash) return NextResponse.json({ error: "Scheduling is not set up on this server." }, { status: 503 });
  try {
    const id = randomUUID();
    const notBefore = Math.floor(Date.now() / 1000) + TIMER_TEST_DELAY_SECONDS;
    await saveTimerTest(id, { owner: session.userKey, dueAt: notBefore * 1000 });
    await qstash.publishJSON({ url: `${getPublicAppUrl()}/api/cron/snipe-scheduler`, body: { timerTestId: id }, notBefore, retries: 0 });
    return NextResponse.json({ id, dueAt: notBefore * 1000 });
  } catch (err) {
    console.error("[TimerTest] could not schedule:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "The scheduler did not accept the test. Snipes would not fire either. Check QSTASH_TOKEN and QSTASH_URL." }, { status: 502 });
  }
}

/** GET /api/timer-test?id=… — has the call arrived, and how late was it? */
export async function GET(request: Request) {
  const session = requireSession(request);
  if (!session.ok) return session.response;
  const id = new URL(request.url).searchParams.get("id") ?? "";
  if (!isRedisConfigured()) return NextResponse.json({ error: "Scheduling is not set up on this server." }, { status: 503 });
  const test = await getTimerTest(id).catch(() => null);
  if (!test || test.owner !== session.userKey) return NextResponse.json({ error: "Unknown test" }, { status: 404 });
  return NextResponse.json({ arrived: Boolean(test.receivedAt), dueAt: test.dueAt, ...(test.receivedAt ? { lateMs: test.receivedAt - test.dueAt } : {}) });
}
