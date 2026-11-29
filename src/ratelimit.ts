import { sha256 } from "./crypto.js";
import type { KV } from "./store.js";

// Fixed-window limits kept in Redis. The public endpoints (registration and
// sign-in) need no account to call, so without limits anyone could loop on
// them and use up the free Redis quota, taking the server down. Counters
// are keyed by a hash of the IP, never the IP itself, and expire with the window.

export interface Limit {
  /** Requests allowed per window. */
  max: number;
  windowSeconds: number;
}

export const LIMITS: Record<string, { perIp: Limit; global?: Limit }> = {
  register: { perIp: { max: 10, windowSeconds: 3600 }, global: { max: 50, windowSeconds: 86_400 } },
  authorize: { perIp: { max: 30, windowSeconds: 600 } },
  callback: { perIp: { max: 30, windowSeconds: 600 } },
  token: { perIp: { max: 60, windowSeconds: 600 } },
  revoke: { perIp: { max: 30, windowSeconds: 600 } },
};

/** The caller's IP as Vercel reports it. */
export function clientIp(req: Request): string {
  const h = req.headers;
  const ip = h.get("x-vercel-forwarded-for") ?? h.get("x-forwarded-for") ?? h.get("x-real-ip") ?? "";
  return ip.split(",")[0]!.trim() || "unknown";
}

async function over(kv: KV, key: string, limit: Limit, now: number): Promise<number | null> {
  const window = Math.floor(now / 1000 / limit.windowSeconds);
  const n = await kv.incr(`rl:${key}:${window}`, limit.windowSeconds);
  if (n <= limit.max) return null;
  return limit.windowSeconds - (Math.floor(now / 1000) % limit.windowSeconds);
}

/** A 429 response if the caller is over a limit, otherwise null. */
export async function rateLimit(kv: KV, req: Request, name: keyof typeof LIMITS, now = Date.now()): Promise<Response | null> {
  const rule = LIMITS[name]!;
  const retry =
    (await over(kv, `${name}:ip:${sha256(clientIp(req)).slice(0, 16)}`, rule.perIp, now)) ??
    (rule.global ? await over(kv, `${name}:all`, rule.global, now) : null);
  if (retry === null) return null;
  return new Response(JSON.stringify({ error: "rate_limited", error_description: "Too many requests. Try again later." }), {
    status: 429,
    headers: { "Content-Type": "application/json", "Retry-After": String(retry), "Cache-Control": "no-store" },
  });
}
