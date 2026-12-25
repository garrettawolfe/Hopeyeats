/**
 * Upstash Redis access.
 *
 * Required env vars: UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN.
 *
 * Stores only use the small `KV` surface below, so tests can inject an
 * in-memory fake with setRedisForTests() instead of touching the network.
 */

import { Redis } from "@upstash/redis";

export interface KV {
  get<T>(key: string): Promise<T | null>;
  set(key: string, value: unknown, opts?: { ex?: number; nx?: boolean }): Promise<unknown>;
  del(...keys: string[]): Promise<number>;
  hget<T>(key: string, field: string): Promise<T | null>;
  hset(key: string, kv: Record<string, unknown>): Promise<number>;
  hsetnx(key: string, field: string, value: unknown): Promise<number>;
  hdel(key: string, ...fields: string[]): Promise<number>;
  eval(script: string, keys: string[], args: string[]): Promise<unknown>;
  hgetall<T extends Record<string, unknown>>(key: string): Promise<T | null>;
}

let client: KV | null = null;
let injected = false;

export function isRedisConfigured(): boolean {
  return injected || Boolean(process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN);
}

/** Returns the client, or null when Redis is not configured. */
export function getRedis(): KV | null {
  if (client) return client;
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  client = new Redis({ url, token }) as unknown as KV;
  return client;
}

/** Returns the client or throws a message fit to show the user. */
export function requireRedis(): KV {
  const r = getRedis();
  if (!r) {
    throw new Error("Storage is not configured: set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN.");
  }
  return r;
}

export function setRedisForTests(fake: KV | null): void {
  client = fake;
  injected = fake !== null;
}
