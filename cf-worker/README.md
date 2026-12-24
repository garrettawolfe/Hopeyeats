# Resy Sniper — Cloudflare Worker

Auto-books Resy reservations at the exact drop time, running on Cloudflare's edge network. Bypasses the Imperva WAF that blocks booking POSTs from Vercel datacenter IPs.

## How it works

1. Every minute, the Worker fires via Cron Trigger and checks if any configured restaurant's booking window is opening right now
2. If `currentETTime` is within 2 minutes of a restaurant's `bookingTime`, it starts a 27-second polling loop hitting `/4/find` every ~1 second
3. The instant a slot appears it calls `/3/details` for the book token, then `/3/book` to confirm
4. Sends an ntfy.sh push notification with the result

## Setup (one-time)

```bash
cd cf-worker

# 1. Install wrangler
npm install -g wrangler

# 2. Log in to Cloudflare
npx wrangler login

# 3. Create the KV namespace
npx wrangler kv namespace create RESY_KV
# → copy the "id" from the output into wrangler.toml [[kv_namespaces]] id = "..."

# 4. Deploy
npx wrangler deploy

# 5. Set the shared secret
npx wrangler secret put RELAY_SECRET
# Enter a random string, e.g.: openssl rand -hex 32
```

## Vercel env vars to add after deploy

```
RESY_RELAY_URL=https://resy-sniper.<your-subdomain>.workers.dev
RESY_RELAY_SECRET=<same value as RELAY_SECRET above>
```

## Using it

After deploying and adding the env vars to Vercel:

1. Open HopeYeats → Settings → **CF Sniper** section
2. Enter your ntfy.sh push topic (optional but recommended)
3. Toggle the restaurants you want auto-sniped
4. Click **Sync to CF Sniper**

The Worker will then fire every minute and auto-book at each restaurant's configured `bookingTime` ET.

## Endpoints

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/config` | `X-API-Key` | Store auth token + restaurant list |
| `GET`  | `/status` | none | Read config summary + recent log |
| `POST` | `/snipe` | `X-API-Key` | Manually trigger immediate snipe |
| `POST` | `/` | `secret` body or `X-API-Key` | Legacy relay proxy (notify/book) |

## KV data

- `config` — `{ authToken, paymentMethodId, ntfyTopic, restaurants[], updatedAt }`
- `booked:{venueId}:{date}` — booking result, TTL 90 days (prevents double-booking)
- `log` — last 50 snipe attempts (rolling)

## Troubleshooting

- **Still getting WAF blocks**: Cloudflare IPs may also be on Imperva's list for this venue. Try testing with `POST /snipe` for one restaurant and check the Worker logs (`npx wrangler tail`).
- **Cron not firing**: Check Cloudflare dashboard → Workers & Pages → resy-sniper → Triggers → Cron Triggers. The free plan allows 100k requests/day — well within budget for 1440 cron invocations/day.
- **Book token expired**: The `/3/details` → `/3/book` flow must complete within 15 minutes of getting the token. This is not an issue since we complete the whole loop in <30 seconds.
