/**
 * QStash helpers: publishing delayed callbacks and verifying their signatures.
 *
 * Env: QSTASH_TOKEN (publish), QSTASH_CURRENT_SIGNING_KEY + QSTASH_NEXT_SIGNING_KEY
 * (verify), optional QSTASH_URL (regional endpoint; defaults to the global one).
 */

import { Client, Receiver } from "@upstash/qstash";

export function getQStashClient(): Client | null {
  const token = process.env.QSTASH_TOKEN;
  if (!token) return null;
  const baseUrl = process.env.QSTASH_URL?.trim() || "https://qstash.upstash.io";
  return new Client({ token, baseUrl });
}

/**
 * Verify that a request really came from QStash. This is the ONLY
 * authentication on /api/cron/* routes, so it fails closed: without both
 * signing keys every request is rejected (no development bypass).
 */
export async function verifyQStashSignature(request: Request, body: string): Promise<boolean> {
  const currentSigningKey = process.env.QSTASH_CURRENT_SIGNING_KEY;
  const nextSigningKey = process.env.QSTASH_NEXT_SIGNING_KEY;
  if (!currentSigningKey || !nextSigningKey) {
    console.warn("[Cron] QStash signing keys not configured — rejecting request");
    return false;
  }
  const signature = request.headers.get("upstash-signature");
  if (!signature) return false;
  try {
    return await new Receiver({ currentSigningKey, nextSigningKey }).verify({ signature, body });
  } catch {
    return false;
  }
}
