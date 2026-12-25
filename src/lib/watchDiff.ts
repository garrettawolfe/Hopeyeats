/**
 * Decides which tables are worth a phone alert, from what was known before.
 *
 * Remembered per restaurant (small enough for Redis): for each date, the
 * matching times last seen. A table is news when it appears on a date we had
 * really looked at, or on a date the restaurant has only just released. It is
 * not news the first time a restaurant is checked, or on a date that was known
 * to have tables but had not been opened yet.
 */

export interface WatchMemory {
  /** settings this memory was built with; a change starts a new baseline */
  signature: string;
  attemptedAt: number;
  /** last check that got an answer */
  okAt?: number;
  /** why the last attempt got no answer, if it did not */
  problem?: string;
  /** last date the previous check could have seen */
  horizon?: string;
  /** soldOut: the calendar said there was nothing, so the date was not opened */
  dates: Record<string, { times: string[]; at: number; soldOut?: boolean }>;
  unopened: string[];
  /** "date|time" → when it was last alerted */
  alerted: Record<string, number>;
}

export interface Observation {
  /** matching tables on the dates that were fully read */
  slots: Array<{ date: string; time: string }>;
  /** dates for which `slots` is the whole answer, including "nothing" */
  readDates: string[];
  /** the subset of `readDates` with no tables at all, at any time */
  soldOutDates: string[];
  /** dates that have tables but were not opened, or could not be */
  unopenedDates: string[];
  horizon: string;
}

const REPEAT_ALERT_MS = 60 * 60 * 1000;

export function emptyMemory(signature: string): WatchMemory {
  return { signature, attemptedAt: 0, dates: {}, unopened: [], alerted: {} };
}

/** Which date to open first: just freed or just released, then never opened, then longest ago. */
export function datePriority(memory: WatchMemory): (date: string) => number {
  if (!memory.okAt) return () => 0;
  return (date) => {
    const known = memory.dates[date];
    // Only a date that was sold out counts as just freed. One with tables at other hours must wait its turn.
    if (known) return known.soldOut ? 0 : 2 + known.at;
    return memory.unopened.includes(date) ? 1 : 0;
  };
}

export function observe(
  memory: WatchMemory,
  seen: Observation,
  today: string,
  now: number,
): { memory: WatchMemory; fresh: Array<{ date: string; time: string }> } {
  const first = !memory.okAt;
  const beyondLastLook = (date: string) => !memory.horizon || date > memory.horizon;
  const isBaselineDate = (date: string) => first || (!memory.dates[date] && (memory.unopened.includes(date) || beyondLastLook(date)));

  const read = new Set(seen.readDates);
  const soldOut = new Set(seen.soldOutDates);
  const timesByDate = new Map<string, Set<string>>([...read].map((d) => [d, new Set<string>()]));
  for (const s of seen.slots) timesByDate.get(s.date)?.add(s.time);

  const alerted: Record<string, number> = {};
  for (const [key, at] of Object.entries(memory.alerted)) if (now - at < REPEAT_ALERT_MS) alerted[key] = at;

  const fresh: Array<{ date: string; time: string }> = [];
  const dates: WatchMemory["dates"] = {};
  for (const [date, entry] of Object.entries(memory.dates)) if (date >= today) dates[date] = entry;
  for (const [date, times] of timesByDate) {
    const before = new Set(memory.dates[date]?.times ?? []);
    for (const time of times) {
      const key = `${date}|${time}`;
      if (isBaselineDate(date) || before.has(time) || alerted[key]) continue;
      fresh.push({ date, time });
      alerted[key] = now;
    }
    dates[date] = { times: [...times].sort(), at: now, ...(soldOut.has(date) ? { soldOut: true } : {}) };
  }

  const unopened = [...new Set([...memory.unopened, ...seen.unopenedDates.filter((d) => first || beyondLastLook(d))])]
    .filter((d) => d >= today && !dates[d]);
  fresh.sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time));
  return {
    fresh,
    memory: { signature: memory.signature, attemptedAt: now, okAt: now, horizon: seen.horizon, dates, unopened, alerted },
  };
}
