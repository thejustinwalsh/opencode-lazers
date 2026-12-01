import { Effect, Stream } from "effect"
import { createBoundedEventIds, EVENT_ID_BUDGET_BYTES } from "./native-events/event-ids.ts"

/**
 * One process-wide fan-out of host events: exactly one live native type-filtered
 * subscription per event-type set, shared by every joined listener regardless of
 * location.
 *
 * OpenCode loads one plugin copy per location. The server protocol says the event
 * stream spans "all server locations" and each event carries its own `location`;
 * the pinned host (`plugin/host.ts` at OpenCode 2.4.1 commit `6f0514`) maps
 * `event.subscribe({ types })` to the internal bus without an ambient Location
 * in the plugin execution path, so one such subscription spans locations for this
 * invocation and version. Type filtering is the public server-plugin surface and
 * is kept: one PubSub per subscription preserves order across its types.
 *
 * - The first copy to join a type set owns the subscription; later copies are
 *   standby listeners: they hear every event through the fan-out and subscribe
 *   only when the owner leaves, fails or ends (newest standby first, so a live
 *   provider generation takes over a retired one, same location included).
 * - Events are de-duplicated by their own id (`id: Event.ID` names one event
 *   across every stream that carries it). The first delivery of an id fans out to
 *   every listener; later deliveries of it are dropped. An event with no id is
 *   never de-duplicated (a key built from type, time and entity could merge two
 *   distinct events), so it is delivered whenever the live stream carries it.
 * - A failed or ended stream is a gap: every listener is told (`failed`/`ended`)
 *   so authoritative reads resynchronize (each attach also resynchronizes), then
 *   the newest member whose own stream never died subscribes at once. A context
 *   whose stream already died is tried again only by the hub's one paced retry
 *   (1 s, hot-loop guard), which visits members in turn from the one that last
 *   died, so immediate attempts are bounded by the members that ever joined,
 *   whatever a dying stream carried first, and an older context that recovers
 *   is reached even while a newer one keeps failing. A synchronous subscribe
 *   failure is a failed stream. A clean owner leave hands over in the same call,
 *   so no gap is reported for it: the new attach resynchronizes. The last leave
 *   retires the hub and cancels its retry.
 *
 * The registry lives on globalThis because every plugin copy loads its own
 * module instance. The key is versioned (`v4`): a deployed older generation
 * keeps its own hub until its copies retire, and the new hub serves new members
 * from the start, so legacy ownership cannot strand the replacement. That
 * overlap is bounded lifecycle migration, not a second product mode: no
 * pair/every-copy selector, environment flag, probe or fallback remains.
 */
type EventStreamContext = {
  event: { subscribe(input: { types: readonly never[] }): Stream.Stream<unknown, unknown> }
}

export type NativeEventListener = {
  /** A subscription attached (also called again after every reattach). */
  attached?(): void
  event(event: unknown): void
  /** A subscription ended or failed: events may have been missed. */
  gap?(reason?: "failed" | "ended"): void
}

type Member = {
  id: symbol
  /** The subscribing location, for the delivery diagnostics; the member's own id when unknown. */
  location: string
  ctx?: EventStreamContext
  listener?: NativeEventListener
  fiber?: { interruptUnsafe(): void }
  /** This member's own stream failed or ended: only the paced retry tries it again. */
  died?: true
}

type Hub = {
  key: string
  types: readonly string[]
  members: Map<symbol, Member>
  /** The member whose host stream is live (at most one). */
  owner: symbol | undefined
  /** The one pending paced retry; any attach or the final leave cancels it. */
  retry: { interruptUnsafe(): void } | undefined
  seen: ReturnType<typeof createBoundedEventIds>
  counts: {
    /** Subscriptions opened (attach events), across all copies. */
    opened: number
    /** Ownership moves after the first attach (leave/failure handover or retry). */
    handovers: number
    /** Failed/ended streams that told every listener of a possible miss. */
    gaps: number
    /** First deliveries of an event id (fanned out). */
    firstSeen: number
    /** Later deliveries of an id already seen (dropped). */
    duplicates: number
    /** Deliveries of events that carry no id (never de-duplicated). */
    unidentified: number
  }
}

const hubsKey = Symbol.for("lazers.native-event-hubs.v4")
const host = globalThis as typeof globalThis & {
  [hubsKey]?: Map<string, Hub>
}
const hubs = () => (host[hubsKey] ??= new Map<string, Hub>())

const each = (hub: Hub, call: (listener: NativeEventListener) => void) => {
  for (const member of [...hub.members.values()]) {
    // A listener may leave during an earlier listener's callback.
    const listener = member.listener
    if (!hub.members.has(member.id) || !listener) continue
    try {
      call(listener)
    } catch {
      // One listener's failure never stops the others or the stream.
    }
  }
}

const eventID = (event: unknown) => {
  const id =
    typeof event === "object" && event !== null ? (event as { id?: unknown }).id : undefined
  return typeof id === "string" && id.length > 0 ? id : undefined
}

/** Newest standby first: a live generation takes over a retired one. */
function newest(hub: Hub, accept: (member: Member) => boolean = () => true) {
  const members = [...hub.members.values()]
  for (let index = members.length - 1; index >= 0; index--) {
    const member = members[index]!
    if (accept(member)) return member
  }
  return undefined
}

function deliver(hub: Hub, event: unknown) {
  const id = eventID(event)
  if (id === undefined) {
    hub.counts.unidentified++
    each(hub, (listener) => listener.event(event))
    return
  }
  if (!hub.seen.add(id)) {
    hub.counts.duplicates++
    return
  }
  hub.counts.firstSeen++
  each(hub, (listener) => listener.event(event))
}

/** A stream that can no longer carry events: tell every listener, then survive. */
function finish(hub: Hub, member: Member, reason: "failed" | "ended") {
  // A voluntary leave already moved ownership: the retired stream reports nothing.
  if (hub.owner !== member.id) return
  hub.owner = undefined
  member.died = true
  hub.counts.gaps++
  each(hub, (listener) => listener.gap?.(reason))
  // A gap callback may already have joined (and attached) a member, or left the last one.
  if (hub.owner !== undefined || hub.members.size === 0) return
  // Never hand straight back to a context whose stream died: two such contexts
  // would ping-pong at full speed whatever each carried before dying.
  const fresh = newest(hub, (candidate) => !candidate.died)
  if (fresh) attach(hub, fresh)
  else pace(hub, member.id)
}

/**
 * The member after `last` in newest-first order, wrapping to the newest: paced
 * retries visit every member in turn, so an older context that recovers is
 * reached even while a newer one keeps failing. A `last` that left restarts
 * at the newest.
 */
function nextAfter(hub: Hub, last: symbol) {
  const members = [...hub.members.values()]
  const index = members.findIndex((member) => member.id === last)
  if (index < 0) return members.at(-1)
  return members[(index - 1 + members.length) % members.length]
}

/** The hub's single paced retry: one attempt per pause while every member's stream died. */
function pace(hub: Hub, last: symbol) {
  hub.retry = Effect.runFork(
    Effect.sleep(1_000).pipe(
      Effect.andThen(
        Effect.sync(() => {
          hub.retry = undefined
          const next = nextAfter(hub, last)
          if (hub.owner === undefined && next) attach(hub, next)
        }),
      ),
    ),
  )
}

function run(hub: Hub, member: Member) {
  const loop = Effect.try(
    () => member.ctx?.event.subscribe({ types: hub.types as never[] }) ?? Stream.empty,
  ).pipe(
    Effect.flatMap((stream) =>
      Stream.runForEach(stream, (event) => Effect.sync(() => deliver(hub, event))),
    ),
    Effect.match({
      // This copy's stream is gone: whatever only it carried may be missed.
      onFailure: () => finish(hub, member, "failed"),
      onSuccess: () => finish(hub, member, "ended"),
    }),
  )
  // The attach announcement (and the subscribe itself) runs a tick after the
  // join/leave/handover call, never inside it: construction and teardown stay
  // free of host reads, and a membership that leaves before the tick starts no
  // subscription and triggers no resync. A leave in between still wins, because
  // it clears the ownership this fiber would otherwise assume.
  // A listener that retires this owner during the announcement interrupts this
  // very fiber (leave), so the subscribe below never starts.
  member.fiber = Effect.runFork(
    Effect.sleep(0).pipe(
      Effect.andThen(Effect.sync(() => each(hub, (listener) => listener.attached?.()))),
      Effect.andThen(loop),
    ),
  )
}

function attach(hub: Hub, member: Member) {
  hub.retry?.interruptUnsafe()
  hub.retry = undefined
  hub.owner = member.id
  hub.counts.opened++
  if (hub.counts.opened > 1) hub.counts.handovers++
  run(hub, member)
}

/**
 * Joins the process-wide fan-out for `types`; the returned function leaves it. The copy hears
 * every event whether or not it holds the live subscription. `location` names the
 * subscribing location for the delivery diagnostics. `options` apply to the first
 * copy that creates the hub for these types.
 */
export function joinNativeEvents(
  ctx: EventStreamContext,
  types: readonly string[],
  listener: NativeEventListener,
  location?: string,
  options: { maxBytes?: number } = {},
): () => void {
  const key = [...types].sort().join("|")
  const all = hubs()
  let hub = all.get(key)
  if (!hub) {
    hub = {
      key,
      types,
      members: new Map(),
      owner: undefined,
      retry: undefined,
      seen: createBoundedEventIds(options.maxBytes ?? EVENT_ID_BUDGET_BYTES),
      counts: {
        opened: 0,
        handovers: 0,
        gaps: 0,
        firstSeen: 0,
        duplicates: 0,
        unidentified: 0,
      },
    }
    all.set(key, hub)
  }
  const joined = hub
  if (joined.owner !== undefined && !joined.members.has(joined.owner)) joined.owner = undefined
  const id = Symbol("native-event-listener")
  // A copy that cannot name its location is its own location: never grouped with another copy
  // (a random name, because every copy's module instance has its own counters).
  const member: Member = {
    id,
    location: location ?? `unnamed-${crypto.randomUUID()}`,
    ctx,
    listener,
  }
  joined.members.set(id, member)
  if (joined.owner === undefined) attach(joined, member)
  let left = false
  return () => {
    if (left) return
    left = true
    const owned = joined.owner === id
    if (owned) {
      // Move ownership first: the retired fiber's end reports nothing afterwards.
      joined.owner = undefined
      member.fiber?.interruptUnsafe()
    }
    joined.members.delete(id)
    // The disposer may outlive this membership, and a settled Effect fiber can
    // retain its callback. Retire every reference that can lead back to the host.
    member.ctx = undefined
    member.listener = undefined
    member.fiber = undefined
    if (owned) {
      const next = newest(joined)
      if (next) attach(joined, next)
    }
    if (joined.members.size === 0) {
      joined.owner = undefined
      joined.retry?.interruptUnsafe()
      joined.retry = undefined
      if (all.get(key) === joined) all.delete(key)
    }
  }
}

/** Per event-type set: listeners, the one live subscription and delivery counters. */
export function nativeEventSubscriptions() {
  return [...hubs().entries()].map(([key, hub]) => ({
    types: key,
    listeners: hub.members.size,
    subscriptions: hub.owner !== undefined && hub.members.has(hub.owner) ? 1 : 0,
    ownerLocation: hub.owner !== undefined ? hub.members.get(hub.owner)?.location : undefined,
    ...hub.counts,
    retainedIDs: hub.seen.size,
    retainedBytes: hub.seen.bytes,
  }))
}
