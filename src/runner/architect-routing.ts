import type { HostSession } from "./host.ts"
import { sameNativeModel } from "./model-route.ts"
import type { ModelPolicy } from "./schema.ts"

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
  reuseCold?: boolean
}

export type ArchitectRoute =
  | { action: "reuse"; sessionID: string; reason: "warm" | "provider-failure" | "cache-cold" }
  | { action: "reuse"; sessionID: string; reason: "initial" }
  | { action: "queue"; sessionID: string; reason: "active" }
  | { action: "fresh"; sessionID: null; reason: "cache-cold" | "missing" }

/** The work a prompt belongs to. Task IDs are the affinity boundary, not the plan owner. */
export type ArchitectTaskStream = {
  projectID: string
  directory: string
  taskIDs: readonly string[]
  dependentTaskIDs?: readonly string[]
  /** The current plan owner has a recorded assignment covering this stream. */
  boundSessionID?: string
  model?: ModelPolicy
}

/** A live Architect together with the task stream it was last assigned. */
export type ArchitectStreamCandidate = {
  session: HostSession
  taskIDs: readonly string[]
  dependentTaskIDs?: readonly string[]
  /** The caller created this session for the current stream before its first model request. */
  initial?: boolean
}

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

function streamInitial(session: HostSession) {
  return (
    session.activityAt === undefined &&
    session.outcome === undefined &&
    (Array.isArray(session.metadata?.lazersStreamTaskIDs) ||
      typeof session.metadata?.lazersStreamTaskIDs === "string")
  )
}

function overlap(left: readonly string[] | undefined, right: ReadonlySet<string>) {
  return left?.reduce((count, value) => count + (right.has(value) ? 1 : 0), 0) ?? 0
}

/**
 * Select the best warm Architect for a task stream. This is deliberately pure: the caller still
 * owns session creation, context replacement and transition recording. A cold matching session is
 * never held merely because it has related history; the caller must compact through a supported
 * native path or create a fresh named session.
 */
export function routeArchitectStream(
  candidates: readonly ArchitectStreamCandidate[],
  stream: ArchitectTaskStream,
  now: number,
  options: ArchitectRoutingOptions,
): ArchitectRoute {
  const taskIDs = new Set(stream.taskIDs)
  const dependentTaskIDs = new Set(stream.dependentTaskIDs ?? [])
  const incomingRelevant = new Set([...taskIDs, ...dependentTaskIDs])
  const matching = candidates
    .filter(({ session }) => {
      return (
        !session.archived &&
        session.agent === "architect" &&
        session.projectID === stream.projectID &&
        session.directory === stream.directory &&
        (!stream.model || sameNativeModel(session.model, stream.model))
      )
    })
    .map((candidate) => ({
      ...candidate,
      direct: overlap(candidate.taskIDs, taskIDs),
      // A stream is related when either side names the other's task. This covers a
      // dependent task B arriving after an Architect worked on prerequisite A.
      dependent: Math.max(
        0,
        overlap(
          [...new Set([...(candidate.taskIDs ?? []), ...(candidate.dependentTaskIDs ?? [])])],
          incomingRelevant,
        ) - overlap(candidate.taskIDs, taskIDs),
      ),
    }))
    .filter(({ direct, dependent }) => direct > 0 || dependent > 0)

  // A current assignment wins over a warm neighbour. Eligibility (role, project,
  // directory and model) was already checked above. A missing binding uses discovery.
  const bound = matching.find(({ session }) => session.id === stream.boundSessionID)
  if (bound) {
    if (
      !bound.session.busy &&
      !bound.session.providerFailure &&
      (bound.initial || streamInitial(bound.session))
    )
      return { action: "reuse", sessionID: bound.session.id, reason: "initial" }
    return routeArchitect(bound.session, now, options)
  }

  const warm = matching
    .filter(
      (candidate) =>
        !candidate.session.busy &&
        candidate.session.providerFailure === undefined &&
        ((candidate.initial ?? false) ||
          cacheWarm(candidate.session, now, options.architectCacheWindowMs) ||
          streamInitial(candidate.session)),
    )
    .toSorted(
      (left, right) =>
        right.direct - left.direct ||
        right.dependent - left.dependent ||
        (right.session.activityAt ?? 0) - (left.session.activityAt ?? 0) ||
        left.session.id.localeCompare(right.session.id),
    )
  const selected = warm[0]?.session
  if (selected) {
    return {
      action: "reuse",
      sessionID: selected.id,
      reason:
        matching.find((candidate) => candidate.session.id === selected.id)?.initial ||
        streamInitial(selected)
          ? "initial"
          : "warm",
    }
  }
  // An active request cannot be replaced safely. Queue behind it, but do not call it a cache hit;
  // the next prompt is routed after the native request reports its actual model activity.
  const active = matching
    .filter(({ session }) => session.busy)
    .toSorted(
      (left, right) =>
        right.direct - left.direct ||
        right.dependent - left.dependent ||
        left.session.id.localeCompare(right.session.id),
    )[0]?.session
  if (active) return { action: "queue", sessionID: active.id, reason: "active" }
  const failed = matching
    .filter(({ session }) => !session.busy && session.providerFailure !== undefined)
    .toSorted(
      (left, right) =>
        right.direct - left.direct ||
        right.dependent - left.dependent ||
        (right.session.activityAt ?? 0) - (left.session.activityAt ?? 0) ||
        left.session.id.localeCompare(right.session.id),
    )[0]?.session
  if (failed) return { action: "reuse", sessionID: failed.id, reason: "provider-failure" }
  return {
    action: "fresh",
    sessionID: null,
    reason: matching.length ? "cache-cold" : "missing",
  }
}

/**
 * Decide which Architect receives work that needs judgement. Pure: callers
 * record the returned reason in a transition before acting on it.
 *
 * 1. A live owner whose cache is likely warm is reused (queued when busy).
 * 2. Otherwise a fresh Architect is created with compact plan context.
 * Context size never extends a cold session's lifetime.
 * An archived or missing owner always gets a fresh Architect.
 */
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
    return options.reuseCold
      ? { action: "reuse", sessionID: owner.id, reason: "cache-cold" }
      : { action: "fresh", sessionID: null, reason: "cache-cold" }
  return { action: "reuse", sessionID: owner.id, reason: "warm" }
}
