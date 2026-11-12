import { createHash } from "node:crypto";

/**
 * Rate limiting for the chat endpoint.
 *
 * /api/chat has no auth and is publicly reachable, and every request spends
 * money with two providers (an OpenAI embedding, a Haiku planning call, a
 * Sonnet generation). This caps that spend three ways: a short per-client
 * burst window, a per-client daily budget, and a site-wide daily circuit
 * breaker. The counters live in the Supabase Postgres the app already uses
 * (`check_rate_limit` in supabase/schema.sql), so this adds no third-party
 * service and works across serverless instances, which an in-process counter
 * would not.
 *
 * Known limit: the per-client caps key on IP, so a caller rotating addresses
 * gets a fresh budget each time. The site-wide daily cap is what bounds the
 * bill in that case. Real per-user limits need accounts, which is a separate
 * roadmap item.
 */

/** Which cap refused a request. Mirrors the RPC's `scope` values. */
export type RateLimitScope = "ip_minute" | "ip_day" | "global_day";

export interface RateLimitDecision {
  allowed: boolean;
  /** The cap that refused the request, or null when it was allowed. */
  scope: RateLimitScope | null;
  /** Seconds until the refusing window resets. 0 when allowed. */
  retryAfter: number;
  ipMinute: number;
  ipDay: number;
  globalDay: number;
  /** True when the limiter could not run and the request was let through. */
  degraded: boolean;
}

export interface RateLimits {
  ipMinute: number;
  ipDay: number;
  globalDay: number;
}

/** Defaults, overridable per deployment. 0 disables an individual cap. */
export const DEFAULT_RATE_LIMITS: RateLimits = {
  ipMinute: 10,
  ipDay: 100,
  globalDay: 2000,
};

/**
 * A limit is read as a non-negative integer. Anything unparseable falls back
 * to the default rather than failing open on a typo, since a misread env var
 * would otherwise silently remove the cap.
 */
export function parseLimit(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.floor(parsed);
}

/** Read per-deployment limits. Called per request so env edits need no rebuild. */
export function rateLimits(
  env: Record<string, string | undefined> = process.env
): RateLimits {
  return {
    ipMinute: parseLimit(
      env.RATE_LIMIT_IP_PER_MINUTE,
      DEFAULT_RATE_LIMITS.ipMinute
    ),
    ipDay: parseLimit(env.RATE_LIMIT_IP_PER_DAY, DEFAULT_RATE_LIMITS.ipDay),
    globalDay: parseLimit(
      env.RATE_LIMIT_GLOBAL_PER_DAY,
      DEFAULT_RATE_LIMITS.globalDay
    ),
  };
}

/**
 * Extract the caller's address.
 *
 * `x-vercel-forwarded-for` is set by the platform and overwrites anything the
 * client sent, so it is checked first. The leftmost entry of a client-supplied
 * `x-forwarded-for` is spoofable in general, which is why it is the last
 * resort rather than the first.
 *
 * `next dev` injects `x-forwarded-for: ::1`, so the limiter is exercised in
 * local development too rather than only existing in production. The
 * "unknown" fallback is for a host that forwards nothing at all; it is a
 * single shared bucket, which is the safe direction to fail.
 */
export function clientAddress(headers: Headers): string {
  const candidates = [
    headers.get("x-vercel-forwarded-for"),
    headers.get("x-real-ip"),
    headers.get("x-forwarded-for")?.split(",")[0],
  ];
  for (const candidate of candidates) {
    const address = candidate?.trim();
    if (address) return address;
  }
  return "unknown";
}

/**
 * Hash the address before it becomes a database key, so no raw IP is stored.
 * The salt is what keeps the digest from being brute-forceable across the
 * IPv4 space; it falls back to the Supabase secret, which is already a
 * server-only value, so the hash is never unsalted even with no extra config.
 * Truncated to 64 bits — ample to keep distinct clients in distinct buckets.
 */
export function clientKey(
  headers: Headers,
  env: Record<string, string | undefined> = process.env
): string {
  const address = clientAddress(headers);
  const salt = env.RATE_LIMIT_SALT ?? env.SUPABASE_SECRET_KEY ?? "";
  return createHash("sha256")
    .update(`${salt}:${address}`)
    .digest("hex")
    .slice(0, 16);
}

interface RateLimitRow {
  allowed: boolean;
  scope: string | null;
  retry_after: number;
  ip_minute: number;
  ip_day: number;
  global_day: number;
}

function allow(degraded: boolean): RateLimitDecision {
  return {
    allowed: true,
    scope: null,
    retryAfter: 0,
    ipMinute: 0,
    ipDay: 0,
    globalDay: 0,
    degraded,
  };
}

/**
 * Count this request and decide whether it may proceed.
 *
 * Fails open. The limiter protects a budget, not secrets, so a Supabase
 * outage should not also take the chat down; the spend exposed is bounded by
 * the length of the outage, and the console error is the signal to look. The
 * missing-function case is called out separately because it means
 * supabase/schema.sql has not been applied, which is a deploy-order problem
 * rather than an outage.
 */
export async function checkRateLimit(
  key: string,
  limits: RateLimits = rateLimits()
): Promise<RateLimitDecision> {
  if (limits.ipMinute === 0 && limits.ipDay === 0 && limits.globalDay === 0) {
    return allow(false);
  }

  // Imported lazily: ./supabase builds its client at module load and throws
  // without credentials, and the pure helpers above are imported by the
  // keyless pipeline checks.
  const { supabase } = await import("./supabase");

  const { data, error } = await supabase.rpc("check_rate_limit", {
    p_key: key,
    p_ip_minute_limit: limits.ipMinute,
    p_ip_day_limit: limits.ipDay,
    p_global_day_limit: limits.globalDay,
  });

  if (error) {
    if (
      error.code === "PGRST202" ||
      /could not find the function/i.test(error.message ?? "")
    ) {
      console.warn(
        "check_rate_limit not found — apply supabase/schema.sql. " +
          "The chat endpoint is UNRATE-LIMITED until it exists."
      );
    } else {
      console.error("Rate limit check failed, allowing request:", error.message);
    }
    return allow(true);
  }

  const row = (data as RateLimitRow[] | null)?.[0];
  if (!row) {
    console.error("Rate limit check returned no row, allowing request");
    return allow(true);
  }

  return {
    allowed: row.allowed,
    scope: row.allowed ? null : (row.scope as RateLimitScope | null),
    retryAfter: row.retry_after ?? 0,
    ipMinute: row.ip_minute ?? 0,
    ipDay: row.ip_day ?? 0,
    globalDay: row.global_day ?? 0,
    degraded: false,
  };
}

/**
 * Copy for a refused request. The AI SDK surfaces a non-OK response body as
 * `error.message` on the client, so this text is shown to the user verbatim —
 * it has to read as a message rather than as an error code.
 */
export function rateLimitMessage(decision: RateLimitDecision): string {
  const minutes = Math.ceil(decision.retryAfter / 60);
  switch (decision.scope) {
    case "ip_minute":
      return `You're sending messages faster than IDMR AI can answer them. Try again in ${decision.retryAfter} second${decision.retryAfter === 1 ? "" : "s"}.`;
    case "ip_day":
      return `You've reached today's message limit. It resets in about ${minutes === 1 ? "a minute" : `${minutes} minutes`}.`;
    case "global_day":
      return "IDMR AI has reached its daily usage cap for everyone. Please try again tomorrow.";
    default:
      return "Rate limit reached. Please try again later.";
  }
}

/** A 429 the chat UI can render as-is. */
export function rateLimitResponse(decision: RateLimitDecision): Response {
  return new Response(rateLimitMessage(decision), {
    status: 429,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "retry-after": String(decision.retryAfter),
      "x-ratelimit-scope": decision.scope ?? "unknown",
    },
  });
}
