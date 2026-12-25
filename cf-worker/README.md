# Resy drop-time Worker (Cloudflare)

An optional helper for HopeYeats. Every minute it checks whether any synced
restaurant's booking window is opening right now (New York time). If so it
polls Resy for the newly released date and books **one** table inside your time
window for that weekday — with no browser open.

**Status: not verified end to end.** The booking rules are unit-tested
(`src/__tests__/worker.test.ts`), but no real booking has been made from this
code, and Resy's bot protection may refuse Cloudflare's IPs. Check the Worker
log in HopeYeats → Settings → Drop-time Worker after the first real drop.

## What it will and will not do

- Runs **every day** at each synced restaurant's drop time until you un-sync it.
- Books only on your preferred days, only inside that day's time window, never on a blackout date.
- Books nothing if your Resy account already has that restaurant on that date, or another reservation in the same meal period that day.
- Books nothing if it cannot read your existing reservations (it will not risk a double booking).
- If a booking request gets no clear answer, it stops, marks that date as done, and (if ntfy is set) tells you to check Resy.
- Restaurants without a known fixed drop time cannot be synced; nothing is defaulted.
- Don't also schedule a Snipe in the app for the same restaurant and date. Both check your reservations first, but they are separate systems.

## Setup (one time)

```bash
cd cf-worker
npx wrangler login
npx wrangler deploy                 # uses the KV namespace id already in wrangler.toml
npx wrangler secret put RELAY_SECRET   # paste a long random value, e.g. from: openssl rand -hex 32
```

Until `RELAY_SECRET` is set the Worker answers every request with 503.

Then set two variables on the HopeYeats server (Railway → Variables) and redeploy it:

```
RESY_RELAY_URL=https://resy-sniper.<your-subdomain>.workers.dev
RESY_RELAY_SECRET=<the same value as RELAY_SECRET>
```

If you create a new KV namespace (`npx wrangler kv namespace create RESY_KV`),
put its id in `wrangler.toml`.

## Using it

HopeYeats → Settings → **Drop-time Worker**: tick the restaurants, then **Sync**.
Sync again after changing restaurants, preferred days, time windows or party size —
the Worker only knows what was last synced. Sync with nothing ticked to turn it off.

## Endpoints

All require the `X-API-Key` header to equal `RELAY_SECRET`.

`POST /fetch` makes one GET or POST to Resy (`api.resy.com` / `resy.com` only) for the app and returns Resy's answer unchanged. The app uses it for all Resy traffic when `RESY_VIA_WORKER=1`, because Resy refuses the Railway server's address. Nothing is stored or logged.

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/config` | Store Resy token, payment method id, preferences and restaurants |
| `DELETE` | `/config` | Forget everything |
| `GET`  | `/status` | Config summary and recent log (never the token or the ntfy topic) |

The old open `GET /status`, `POST /snipe` and relay-proxy `POST /` endpoints were removed.

## KV keys

- `config` — `{ authToken, paymentMethodId, ntfyTopic, prefs, restaurants[], updatedAt }`
- `done:{venueId}:{date}` — this venue+date is finished (booked, uncertain, or skipped)
- `log` — last 50 entries

## Limits

Workers Free allows 50 outbound requests per invocation. `SUBREQUEST_BUDGET`
(default 45, in `wrangler.toml`) is shared between all restaurants dropping in
the same minute, so several simultaneous drops are each polled less often.
On a paid plan you can raise it.

## Troubleshooting

- `npx wrangler tail` shows live logs.
- "every availability check was refused" in the log means Resy blocked the Worker's requests.
- "existing reservations could not be read" usually means the synced Resy token expired — reconnect Resy in HopeYeats and sync again.
