# HopeYeats — Codebase Guide

## Overview

HopeYeats ("WolfePack Eats" in the UI) is a personal Next.js 16 (App Router) app that watches hot NYC restaurants for open tables, notifies, and can book Resy tables — interactively, by auto-book while the page is open, or by a server-side "snipe" at a restaurant's drop time. TypeScript, Tailwind, Upstash Redis + QStash, an optional Cloudflare Worker in `cf-worker/`. Hosted on Railway.

## Commands

```bash
npm run dev            # Next.js dev server
npm run build          # production build
npm test               # vitest (all network is mocked)
npm run typecheck      # tsc --noEmit
npm run verify:venues  # check Resy venue ids/slugs/booking windows and SevenRooms slugs against live public endpoints
```

There is no lint script. `npm run typecheck`, `npm test` and `npm run build` must pass before merging.

## What works per platform (be honest in UI copy)

| Platform | Monitoring | Booking |
|----------|-----------|---------|
| **Resy** | Yes — venue calendar + `/4/find`, anonymous. Resy's bot protection (Imperva) can refuse the server; that is reported as "could not check", never as "no tables". | Yes — on the user's own Resy token: tap-to-book, auto-book (page open), scheduled snipe (QStash), drop-time Worker (Cloudflare). |
| **SevenRooms** | Yes — public widget endpoint `api-yoa/availability/widget/range` (exactly 1 or 3 days per request; anything else is refused). DoorDash-listed restaurants are SevenRooms venues, so they are covered here; DoorDash itself may show a different allocation. | No. Deep link to SevenRooms / DoorDash. |
| **OpenTable** | From the owner's own Chrome, by the companion extension (`extension/`). The server is blocked; without the companion, cards say so and link out. | The companion opens the page with date and party filled in; the person picks a time and finishes. |
| **DoorDash** | Same companion, for the restaurants in `ON_DOORDASH`. | Same. |

The Live page's monitoring and auto-book run **only while it is open in a browser**. Background phone alerts (ntfy), scheduled snipes and the Worker run without one. Background alerts only book when the user has switched on server-side booking, which stores their Resy login encrypted; then restaurants marked for auto-book are checked every round and the first table inside the user's days and hours is booked, once per restaurant.

Do not add CAPTCHA solving, proxy rotation or other ways around bot protection. When a platform blocks the server, say so and link out.

## Security model

- One shared password, `APP_PASSWORD` (env). `POST /api/session` checks it in constant time, rate-limits guesses, and sets a signed HttpOnly `SameSite=Lax` cookie (`hy_session`, 30 days). The typed first name selects the settings profile and scopes server-side data (snipes, notify log, companion results).
- **Every API route must start with `requireSession(request)`** from `src/lib/auth.ts`. `src/__tests__/routeGuards.test.ts` discovers routes from disk and fails if one answers an anonymous caller with anything but 401 (or 503 when `APP_PASSWORD` is unset). Exemptions: `/api/session` (login) and `/api/cron/*` (QStash signature via `verifyQStashSignature`, no dev bypass).
- Missing `APP_PASSWORD` ⇒ every route answers 503 with a message naming the variable. The old password that was hardcoded in the client is rejected even if configured.
- The server never remembers a "current Resy user". Each request carries the caller's own Resy token; caches in `resyBooking.ts` are keyed by token hash.
- Scheduled snipes store the Resy token encrypted (`sealSecret`), the QStash payload is only `{ snipeId }`, and `toPublicSnipe` is an allow-list.
- The Chrome companion authenticates with a pairing key (`wpc_…`, only its hash is stored) that opens `/api/companion` GET/POST and nothing else.
- Route files may only export HTTP handlers and route config — put helpers in `src/lib`.

## Architecture

### Pages (`src/app`)

All three pages are wrapped in `<AuthGate>` (server-verified session) and `<AppShell>`.

| Page | Purpose |
|------|---------|
| `page.tsx` | Live tab: polling loop, restaurant cards, tap-to-book, auto-book toggles, settings drawer, activity log. The loop reads everything through refs so it never runs on a stale closure. Auto-book restaurants are checked every poll; the rest rotate in groups of 10 every ~90 s; OpenTable/SevenRooms every 5th cycle. |
| `snipe/page.tsx` | Schedule a server-side snipe for the next drop. |
| `notify/page.tsx` | Bulk-place Resy "Notify Me" requests. |

### Components (`src/components`)

`AuthGate` (session context), `AppShell`/`AppNav`, `LoginPage`, `SettingsDrawer`, `ResyConnectCard`, `BackgroundAlertsCard`, `ResyCookieSync`, `RestaurantMonitorCard`, `SnipePanel`, `DebugPanel`, `LogPanel`, `Toast`.

### Lib (`src/lib`)

| File | Purpose |
|------|---------|
| `auth.ts` | Password check, signed tokens, `requireSession`, login throttle, `sealSecret`/`openSecret` |
| `nyTime.ts` | New York dates, DST-correct `zonedTimeToUtc`, `nextDropInstant`, `diningDateForNextDrop`, `parseBookingTimeTo24`. Use these instead of `toISOString()` or fixed UTC offsets. |
| `appUrl.ts` | `getPublicAppUrl()` (`APP_URL` → `RAILWAY_PUBLIC_DOMAIN`; throws in production otherwise), `isSafeOutboundUrl()` |
| `resyFetch.ts` | The one door to Resy. With `RESY_VIA_WORKER=1` every Resy request is made by the owner's Cloudflare Worker (`POST /fetch`), because Resy refuses Railway's address but accepts Cloudflare's. One fixed route: if Resy refuses that too, say so and stop. Never call `fetch` on a Resy URL directly. |
| `resyApi.ts` | Resy read client: `findAvailabilityDetailed`, `fetchVenueCalendar`, `checkVenueAvailability` — each returns an explicit outcome (`blocked`, `rate_limited`, `venue_not_found`, `error`) rather than an empty list |
| `resyBooking.ts` | `validateResyToken`, `getSlotDetails`, `bookReservation` (flags `uncertain` outcomes), reservation lookup and meal-period conflicts |
| `resyMonitor.ts` | Per-client snapshot diffing. `updateSnapshot` must not be called for a failed check. |
| `slotSelection.ts` / `slotFilters.ts` | What counts as an acceptable slot (shared by browser and server). Unattended booking requires explicit days and a bounded window. |
| `resyPace.ts` | One monitoring poll at a time server-wide; stops all monitoring requests for 10–60 min when Resy refuses. Do not raise the polling rate: ~270 requests in 35 s got the Railway address refused, which also threatens booking. |
| `bookingList.ts` | Who the server may book for and where: one Redis hash per person, changed one field at a time so "off" can never be undone by another save. While it is on, `resy-monitor` refuses to auto-book for that person's open pages. |
| `outbox.ts` | Phone messages that must arrive (booked, unclear) are kept in Redis until ntfy takes them |
| `autoBook.ts` | The rules for booking one table unattended, shared by the page's auto-book and the background watcher |
| `backgroundWatch.ts` | Phone alerts, and optional booking, with no browser open: a loop started by `src/instrumentation.ts` when the server starts. Every 90 s it checks the 5 Resy and 2 SevenRooms restaurants that have waited longest, under the same pacing and pause rules as the page. Rests 2-7 AM New York. OpenTable is not covered. |
| `dropLog.ts` | Learns release times: the watcher records between which two checks a booking window grew by a day (`[Drops]` in the logs, `/api/drop-times`) |
| `watchDiff.ts` | What counts as a new table (pure). A failed check, a first look, or a date not opened before is never news. |
| `watchSettings.ts`, `pushDedupe.ts` | A device saves only what changed on it (PATCH), so devices do not overwrite each other; the page and the watcher never push the same table twice |
| `watchStore.ts` | Per-user alert settings and memory in Redis; one server process per round |
| `resyCheck.ts`, `sevenRoomsCheck.ts` | One restaurant check, shared by the page's routes and the watcher |
| `companion.ts` | Which OpenTable/DoorDash page the Chrome companion opens next (releases first, then longest ago), what is news, pairing keys, an hour's rest after a bot check |
| `bookingLock.ts` | Per-account, per-date booking lock shared by snipes, auto-book and tap-to-book |
| `snipeRunner.ts` | The snipe loop (pure, dependency-injected, heavily tested) |
| `snipeStore.ts` / `snipeValidation.ts` | Snipes in Redis (one hash field each, atomic run claim), request validation |
| `externalMonitor.ts` | SevenRooms / OpenTable URLs, parsers, outcome roll-up |
| `syncedCookies.ts`, `notifyRecords.ts`, `redis.ts`, `qstash.ts` | Per-user stores and service clients |
| `notifications.ts` | ntfy + webhook dispatch with URL/topic validation |
| `settings.ts` | Per-profile settings in localStorage (`normalizeSettings` strips retired fields such as a stored Resy password) |
| `clientApi.ts`, `useResyAuth.ts`, `useBackgroundAlerts.ts` | Browser fetch wrapper (signals sign-out), Resy connection hook |
| `workerSync.ts` | Builds the restaurant list sent to the Worker from server-side data |

### API routes (`src/app/api`)

| Route | Purpose |
|-------|---------|
| `session` | Sign in / who am I / sign out |
| `resy-auth` | Validate a Resy token or exchange email+password for one (nothing stored server-side) |
| `resy-monitor` | NDJSON stream: per-restaurant results with `status`, auto-book events |
| `resy-book` | Book one slot on the caller's Resy account |
| `resy-notify` | Place Resy Notify requests; per-user log |
| `scheduled-snipes` | Create / list / cancel snipes |
| `cron/snipe-scheduler` | QStash callback ~45 s before the drop: claims the run, waits for the drop, runs `runSnipe` |
| `drop-times` | Release times the server has seen for itself |
| `timer-test` | "Test the timer" on the Snipe tab: a real delayed QStash call to the snipe callback that books nothing |
| `opentable-monitor`, `sevenrooms-monitor` | External availability with explicit `status` per restaurant |
| `resy-cookies` | Optional per-user cookie sync |
| `companion` | Chrome companion: next page to open, what it saw, pairing |
| `watch` | Background alerts: status, on/update, off, test push |
| `cf-sync` | Push config to / read status from the Cloudflare Worker |

### Chrome companion (`extension/`)

`background.js` (one page every ~90 s in its own window, every 12 s while a restaurant releases) and `reader.js` (injected; reads the visible times). The reader only clicks date and party choices, never a time or a reserve button, and never answers a bot check. It reports `ok` only when restaurant, date and party are confirmed; otherwise it sends a masked outline of the page, readable at `GET /api/companion?layouts=1`, which is how to adapt it to the real pages. `node scripts/test-companion.cjs` runs it in Chromium against stand-in pages.

### Cloudflare Worker (`cf-worker/`)

`worker.js` (entry) → `handlers.js` (I/O) → `lib.js` (pure rules, tested from `src/__tests__/worker.test.ts`). See `cf-worker/README.md`. Deploying it is a manual step (`npx wrangler deploy`).

## Key invariants

- A failed or blocked check is never presented as "no availability", in data or in UI copy.
- **Every `/3/book` call in the app must first `acquire` the account+date lock from `src/lib/bookingLock.ts` and then `settle` it.** The key is Resy's account id, not the token. An unclear outcome blocks unattended booking for that evening for a day. The Cloudflare Worker does not share this lock (it only re-reads reservations just before booking), so do not use it and a scheduled snipe for the same evening.
- At most one booking per snipe run / per Worker drop / per auto-book restaurant; an unclear `/3/book` response stops further attempts until Resy's reservation list answers.
- Nothing is defaulted for unknown restaurant data: no drop time ⇒ cannot be synced to the Worker; no time window ⇒ nothing is auto-booked.
- Identifiers in `src/data/restaurants.ts` must be verified against the platform (see `npm run verify:venues`) — never guessed. `src/data/verification.ts` records what was checked and how.
- `advanceDays` = how many days ahead the platform lets you book; `bookingTime` = New York wall-clock time of the daily release, or `null` if unknown/rolling.

## Testing

`src/__tests__/` — auth and route guards, time zones/DST and drop times, public URL resolution, slot selection and filters, the snipe loop (idempotency, uncertain outcomes), snipe store and scheduling routes, monitoring outcomes and external-platform parsing, the Worker (auth, slot choice, double-booking), restaurant data integrity, notifications, logger. Network, Redis and QStash are always mocked; tests never contact Resy.

UI checks are done with Playwright against a local production build (`APP_PASSWORD=… npx next start`) at 375, 768 and 1280 px.

## Environment variables

See `.env.local.example`. Required: `APP_PASSWORD`. For scheduled snipes: `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `QSTASH_TOKEN`, `QSTASH_CURRENT_SIGNING_KEY`, `QSTASH_NEXT_SIGNING_KEY`, and `APP_URL` unless `RAILWAY_PUBLIC_DOMAIN` is present. Optional: `SESSION_SECRET`, `QSTASH_URL`, `RESY_RELAY_URL`, `RESY_RELAY_SECRET`, `RESY_VIA_WORKER`.

Resy tokens, ntfy topics and webhook URLs are entered in the app and kept in the browser's localStorage. Turning on background alerts also stores the ntfy topic and dining preferences in Redis.

The watcher and the API routes are separate bundles in one process, so state they share (`resyPace.ts`) must live on `globalThis`.
