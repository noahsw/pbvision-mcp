import { Redis } from "@upstash/redis";
import { ConfigError } from "./config.js";

// A tiny key-value store. The server keeps OAuth bookkeeping, the
// (encrypted) PB Vision token, and the coach's own notes and reviewed-game
// list here. Game data itself is always fetched live from PB Vision.

export interface SetOptions {
  ttlSeconds?: number;
  /** Only set if the key does not exist. */
  nx?: boolean;
}

export interface KV {
  get(key: string): Promise<string | null>;
  /** Returns false only when `nx` was set and the key already existed. */
  set(key: string, value: string, opts?: SetOptions): Promise<boolean>;
  del(key: string): Promise<void>;
  /** Atomically read and delete (for one-time codes). */
  take(key: string): Promise<string | null>;
  /** Increment a counter; the TTL starts with the first increment. */
  incr(key: string, ttlSeconds: number): Promise<number>;
  /** Delete only if the key still holds this value (for locks). */
  delIfEquals(key: string, value: string): Promise<void>;
}

export class RedisKV implements KV {
  constructor(private readonly redis: Redis) {}

  static fromEnv(env: Record<string, string | undefined> = process.env): RedisKV {
    const url = env.UPSTASH_REDIS_REST_URL ?? env.KV_REST_API_URL;
    const token = env.UPSTASH_REDIS_REST_TOKEN ?? env.KV_REST_API_TOKEN;
    if (!url || !token) {
      throw new ConfigError(
        "No Redis configured. Add Upstash Redis to the Vercel project (it sets KV_REST_API_URL and KV_REST_API_TOKEN).",
      );
    }
    return new RedisKV(new Redis({ url, token, automaticDeserialization: false }));
  }

  async get(key: string): Promise<string | null> {
    return (await this.redis.get<string>(key)) ?? null;
  }

  async set(key: string, value: string, opts: SetOptions = {}): Promise<boolean> {
    const o: Record<string, unknown> = {};
    if (opts.ttlSeconds) o.ex = opts.ttlSeconds;
    if (opts.nx) o.nx = true;
    const res = await this.redis.set(key, value, o as never);
    return res === "OK" || res === (true as unknown);
  }

  async del(key: string): Promise<void> {
    await this.redis.del(key);
  }

  async take(key: string): Promise<string | null> {
    return (await this.redis.getdel<string>(key)) ?? null;
  }

  async incr(key: string, ttlSeconds: number): Promise<number> {
    const n = await this.redis.incr(key);
    if (n === 1) await this.redis.expire(key, ttlSeconds);
    return n;
  }

  async delIfEquals(key: string, value: string): Promise<void> {
    await this.redis.eval(
      'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end',
      [key],
      [value],
    );
  }
}

/** In-memory store for tests and local runs. */
export class MemoryKV implements KV {
  private readonly data = new Map<string, { v: string; exp?: number }>();
  constructor(private readonly now: () => number = Date.now) {}

  private live(key: string) {
    const e = this.data.get(key);
    if (!e) return undefined;
    if (e.exp !== undefined && e.exp <= this.now()) {
      this.data.delete(key);
      return undefined;
    }
    return e;
  }

  async get(key: string) {
    return this.live(key)?.v ?? null;
  }

  async set(key: string, value: string, opts: SetOptions = {}) {
    if (opts.nx && this.live(key)) return false;
    this.data.set(key, { v: value, exp: opts.ttlSeconds ? this.now() + opts.ttlSeconds * 1000 : undefined });
    return true;
  }

  async del(key: string) {
    this.data.delete(key);
  }

  async take(key: string) {
    const v = await this.get(key);
    this.data.delete(key);
    return v;
  }

  async incr(key: string, ttlSeconds: number) {
    const e = this.live(key);
    const n = (e ? Number(e.v) : 0) + 1;
    this.data.set(key, { v: String(n), exp: e?.exp ?? this.now() + ttlSeconds * 1000 });
    return n;
  }

  async delIfEquals(key: string, value: string) {
    if (this.live(key)?.v === value) this.data.delete(key);
  }

  keys(): string[] {
    return [...this.data.keys()].filter((k) => this.live(k));
  }
}
