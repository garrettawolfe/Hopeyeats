import type { KV } from "@/lib/redis";

/** In-memory stand-in for Upstash Redis. Every call yields to the event loop first, like a network client. */
export class FakeKV implements KV {
  strings = new Map<string, unknown>();
  hashes = new Map<string, Map<string, unknown>>();
  private clone<T>(v: T): T {
    return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
  }
  private async tick() {
    await new Promise((r) => setTimeout(r, 0));
  }
  async get<T>(key: string): Promise<T | null> {
    await this.tick();
    return this.strings.has(key) ? (this.clone(this.strings.get(key)) as T) : null;
  }
  async set(key: string, value: unknown, opts?: { ex?: number; nx?: boolean }): Promise<unknown> {
    await this.tick();
    if (opts?.nx && this.strings.has(key)) return null;
    this.strings.set(key, this.clone(value));
    return "OK";
  }
  async del(...keys: string[]): Promise<number> {
    await this.tick();
    let n = 0;
    for (const k of keys) {
      if (this.strings.delete(k)) n++;
      if (this.hashes.delete(k)) n++;
    }
    return n;
  }
  /** Supports the one script the app uses: compare, then replace or delete. */
  async eval(_script: string, keys: string[], args: string[]): Promise<unknown> {
    await this.tick();
    if (this.strings.get(keys[0]) !== args[0]) return 0;
    if (args[1]) this.strings.set(keys[0], args[1]);
    else this.strings.delete(keys[0]);
    return 1;
  }
  async hget<T>(key: string, field: string): Promise<T | null> {
    await this.tick();
    const h = this.hashes.get(key);
    return h?.has(field) ? (this.clone(h.get(field)) as T) : null;
  }
  async hset(key: string, kv: Record<string, unknown>): Promise<number> {
    await this.tick();
    let h = this.hashes.get(key);
    if (!h) this.hashes.set(key, (h = new Map()));
    for (const [f, v] of Object.entries(kv)) h.set(f, this.clone(v));
    return Object.keys(kv).length;
  }
  async hsetnx(key: string, field: string, value: unknown): Promise<number> {
    await this.tick();
    let h = this.hashes.get(key);
    if (!h) this.hashes.set(key, (h = new Map()));
    if (h.has(field)) return 0;
    h.set(field, this.clone(value));
    return 1;
  }
  async hdel(key: string, ...fields: string[]): Promise<number> {
    await this.tick();
    const h = this.hashes.get(key);
    let n = 0;
    for (const f of fields) if (h?.delete(f)) n++;
    return n;
  }
  async hgetall<T extends Record<string, unknown>>(key: string): Promise<T | null> {
    await this.tick();
    const h = this.hashes.get(key);
    if (!h || h.size === 0) return null;
    return this.clone(Object.fromEntries(h)) as T;
  }
}
