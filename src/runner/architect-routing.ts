import type { HostSession } from "./host.ts"

/**
 * Prompt-cache warmth window. Advertised prompt-cache lifetimes differ by
 * provider; five minutes is the common floor. Anthropic's default cache TTL is
 * five minutes and is refreshed on a hit. OpenAI documents cached prefixes
 * surviving roughly five to ten minutes of inactivity. OpenRouter passes
 * through the underlying provider's caching. A session idle longer than this is
 * treated as cold; the estimate is a cost heuristic, not a guarantee.
 */
export const DEFAULT_ARCHITECT_CACHE_WINDOW_MS = 5 * 60_000

export type ArchitectRoutingOptions = {
  architectCacheWindowMs: number
}

export type ArchitectRoute =
  | { action: "reuse"; sessionID: string; reason: "warm" | "provider-failure" | "cache-cold" }
  | { action: "reuse"; sessionID: string; reason: "initial" }
  | { action: "queue"; sessionID: string; reason: "active" }
  | { action: "fresh"; sessionID: null; reason: "missing" }

export function architectCacheWindowMs(value: unknown): number {
  if (value === undefined) return DEFAULT_ARCHITECT_CACHE_WINDOW_MS
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw new Error("architectCacheWindowMs must be a positive integer number of milliseconds")
  return value
}

/**
 * Context size is the newest request's prompt size. `usage` and `tokens` are cumulative spend
 * over the whole session, so they say nothing about how full the window is and are never a
 * context size. Unknown remains null; this value is diagnostic, not a reuse rule.
 */
export function architectContextTokens(session: HostSession): number | null {
  return session.contextTokens ?? null
}

/** Estimated expiry of the session's measured model activity under the configured window. */
export function sessionCacheExpiresAt(session: HostSession, cacheWindowMs: number) {
  return (
    session.dispatchCache?.expiresAt ??
    (session.activityAt === undefined ? undefined : session.activityAt + cacheWindowMs)
  )
}

function cacheWarm(session: HostSession, now: number, cacheWindowMs: number) {
  const expiresAt = sessionCacheExpiresAt(session, cacheWindowMs)
  return expiresAt !== undefined && now < expiresAt
}

/** Classify the bound session on delivery. Cache expiry preserves the live binding. */
export function routeArchitect(
  owner: HostSession | null | undefined,
  now: number,
  options: ArchitectRoutingOptions,
): ArchitectRoute {
  if (!owner || owner.archived || owner.agent !== "architect")
    return { action: "fresh", sessionID: null, reason: "missing" }
  if (owner.busy) return { action: "queue", sessionID: owner.id, reason: "active" }
  if (owner.providerFailure !== undefined)
    return { action: "reuse", sessionID: owner.id, reason: "provider-failure" }
  if (!cacheWarm(owner, now, options.architectCacheWindowMs))
    return { action: "reuse", sessionID: owner.id, reason: "cache-cold" }
  return { action: "reuse", sessionID: owner.id, reason: "warm" }
}
