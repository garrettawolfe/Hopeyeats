import { NextResponse } from "next/server";
import { requireSession } from "@/lib/auth";
import { loadDropRecords, observedDropTime, type ObservedDropTime } from "@/lib/dropLog";
import { isRedisConfigured } from "@/lib/redis";

/** GET /api/drop-times — release times this server has seen for itself: { restaurantId: { time, seen, of } } */
export async function GET(request: Request) {
  const session = requireSession(request);
  if (!session.ok) return session.response;
  const observed: Record<string, ObservedDropTime> = {};
  if (isRedisConfigured()) {
    try {
      for (const [id, record] of Object.entries(await loadDropRecords())) {
        const time = observedDropTime(record);
        if (time) observed[id] = time;
      }
    } catch (err) {
      console.error("[Drops] could not load:", err instanceof Error ? err.message : err);
    }
  }
  return NextResponse.json({ observed }, { headers: { "Cache-Control": "no-store" } });
}
