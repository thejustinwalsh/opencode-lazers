import { Effect } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { timedRpc } from "../diagnostics/stall-probe.ts"
import { openStream, type Stream } from "./client.ts"
import { STREAM_LEASE_MS, Streams, type StreamAnchorInput, type StreamFrame } from "./contract.ts"
import { acquireReaderPool, type ReaderPool } from "./pool.ts"
import { findHostSource, hostRuntime, openHostStream } from "./host-source.ts"
import { findSource, type StreamContext } from "./source.ts"
import "./sources/index.ts"
import "./sources/host-index.ts"
import type { Columns } from "./frame.ts"
import type { OperatorTarget, OperatorScope } from "../projects/operator-access.ts"
import { resolveOperatorScope, sameOperatorScope } from "../projects/operator-access.ts"
import { databaseChanges } from "../database-events.ts"
import { subscribeCoreRegistry } from "../core/registry.ts"
import { canonicalPath } from "../projects/scope.ts"

/**
 * The server side of the stream RPC: each GUI stream wraps an `openStream` on the copy tier. The
 * service keeps the streams and their leases; the registration below wires it to plugin RPC.
 */
export class UnknownStreamError extends Error {
  constructor(readonly stream: string) {
    super(`Stream ${stream} is not open`)
    this.name = "UnknownStreamError"
  }
}
class StreamFailedError extends Error {
  constructor(
    readonly stream: string,
    message: string,
  ) {
    super(message)
    this.name = "StreamFailedError"
  }
}

type Entry = {
  stream: Stream<Columns>
  seq: number
  /** Calls in flight: their response carries the frame, so no `changed` event is pushed. */
  busy: number
  lease: ReturnType<typeof setTimeout> | undefined
  off(): void
  /** The source's `release` for the filter its `authorize` returned; once, when dropped. */
  release?: () => void
  /** Revalidates a registered-project selection before a result becomes visible. */
  validate?: () => boolean
  /** Registry subscriptions are released with this stream lease. */
  offScope?: () => void
}

export type StreamsService = ReturnType<typeof createStreamsService>

const encode = (bytes: Uint8Array) =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64")

export function createStreamsService(options: {
  pool: Pick<ReaderPool, "attach">
  /** Called after a frame arrives that no response carried. */
  changed(stream: string, seq: number): void
  leaseMs?: number
  /** Given to a source's `authorize`; a source that has one cannot be opened without it. */
  context?: StreamContext
  /** The current database's registered-project resolver, available only to openOperator. */
  resolveOperatorScope?(target: OperatorTarget): OperatorScope
  /** Registry changes invalidate registered-project scope, not ordinary session streams. */
  watchOperatorScope?(changed: () => void): () => void
}) {
  const leaseMs = options.leaseMs ?? STREAM_LEASE_MS
  const streams = new Map<string, Entry>()
  const opening = new Map<string, object>()
  let disposed = false

  const drop = (id: string) => {
    opening.delete(id)
    const entry = streams.get(id)
    if (!entry) return false
    streams.delete(id)
    clearTimeout(entry.lease)
    entry.offScope?.()
    entry.off()
    entry.stream.close()
    try {
      entry.release?.()
    } catch {
      // A source's bookkeeping never fails a close.
    }
    return true
  }
  const renew = (id: string, entry: Entry) => {
    clearTimeout(entry.lease)
    entry.lease = setTimeout(() => drop(id), leaseMs)
    entry.lease.unref()
  }
  const need = (id: string) => {
    const entry = streams.get(id)
    if (!entry) throw new UnknownStreamError(id)
    renew(id, entry)
    return entry
  }
  const scopeIsCurrent = (check: Entry["validate"]) => {
    try {
      return check?.() ?? true
    } catch {
      // An unavailable or changed registry revokes this stream rather than serving a stale scope.
      return false
    }
  }
  const frame = (id: string, entry: Entry): StreamFrame => {
    const bytes = entry.stream.bytes
    if (!bytes) throw new StreamFailedError(id, "The stream has no frame yet")
    return {
      seq: entry.seq,
      data: encode(bytes),
      anchor: entry.stream.anchor as StreamAnchorInput,
    }
  }
  const validate = (id: string, entry: Entry) => {
    const current = scopeIsCurrent(entry.validate)
    if (!current && streams.get(id) === entry) drop(id)
    return current
  }
  const respond = async (id: string, entry: Entry, run: () => Promise<void>) => {
    entry.busy++
    try {
      if (!validate(id, entry))
        throw new StreamFailedError(id, "The registered-project scope changed; reopen the stream")
      await run()
      if (!validate(id, entry))
        throw new StreamFailedError(id, "The registered-project scope changed; reopen the stream")
    } catch (error) {
      throw new StreamFailedError(id, error instanceof Error ? error.message : String(error))
    } finally {
      entry.busy--
    }
    return frame(id, entry)
  }

  return {
    async open(
      input: {
        stream: string
        source: string
        filter: unknown
        order: string
        window: number
        anchor?: StreamAnchorInput
      },
      signal?: AbortSignal,
    ) {
      return openWith(input, signal)
    },
    async openOperator(
      input: {
        stream: string
        source: string
        filter: unknown
        order: string
        window: number
        anchor?: StreamAnchorInput
      },
      target: OperatorTarget,
      signal?: AbortSignal,
    ) {
      return openWith(input, signal, target)
    },
    operatorScope(target: OperatorTarget = { kind: "all" }) {
      if (!options.resolveOperatorScope) throw new Error("Operator access is unavailable")
      return options.resolveOperatorScope(target)
    },
    read(input: { stream: string }) {
      const entry = need(input.stream)
      if (!validate(input.stream, entry))
        throw new StreamFailedError(
          input.stream,
          "The registered-project scope changed; reopen the stream",
        )
      return frame(input.stream, entry)
    },
    async slide(input: { stream: string; delta: number }) {
      const entry = need(input.stream)
      return respond(input.stream, entry, () => entry.stream.slide(input.delta))
    },
    async seek(input: { stream: string; anchor: StreamAnchorInput }) {
      const entry = need(input.stream)
      return respond(input.stream, entry, () => entry.stream.seek(input.anchor as never))
    },
    touch(input: { stream: string }) {
      const entry = streams.get(input.stream)
      if (entry && validate(input.stream, entry)) renew(input.stream, entry)
      return { alive: entry !== undefined && streams.get(input.stream) === entry }
    },
    close: (input: { stream: string }) => ({ closed: drop(input.stream) }),
    /** Streams currently held, for diagnostics and tests. */
    get size() {
      return streams.size
    },
    /** Close every stream: the registration ended. */
    dispose() {
      disposed = true
      opening.clear()
      for (const id of [...streams.keys()]) drop(id)
    },
  }

  type OpenInput = {
    stream: string
    source: string
    filter: unknown
    order: string
    window: number
    anchor?: StreamAnchorInput
  }
  type RegisteredSource =
    NonNullable<ReturnType<typeof findSource>> | NonNullable<ReturnType<typeof findHostSource>>
  type OpenAccess = {
    context?: StreamContext
    validateScope?: Entry["validate"]
  }
  type Admission = { filter: unknown; release?: () => void }

  function errorMessage(error: unknown) {
    return error instanceof Error ? error.message : String(error)
  }

  function failedOpen(stream: string, error: unknown) {
    return new StreamFailedError(stream, errorMessage(error))
  }

  function forgetOpen(stream: string, request: object) {
    if (opening.get(stream) === request) opening.delete(stream)
  }

  function sourceFor(input: OpenInput, request: object): RegisteredSource {
    const source = findSource(input.source) ?? findHostSource(input.source)
    if (!source) {
      forgetOpen(input.stream, request)
      throw new StreamFailedError(input.stream, `Unknown source ${input.source}`)
    }
    return source
  }

  function operatorAccess(
    input: OpenInput,
    source: RegisteredSource,
    target: OperatorTarget | undefined,
    request: object,
  ): OpenAccess {
    const base = options.context
    if (target === undefined) return { context: base }
    if (!options.resolveOperatorScope || !base) {
      forgetOpen(input.stream, request)
      throw new StreamFailedError(input.stream, "Operator access is unavailable")
    }
    if (
      !/^(tasks|radar|models)\./.test(input.source) ||
      findHostSource(input.source) ||
      !source.authorize
    ) {
      forgetOpen(input.stream, request)
      throw new StreamFailedError(
        input.stream,
        "Operator access requires a scoped stored Tasks, Radar or Models source.",
      )
    }
    let scope: OperatorScope
    try {
      scope = options.resolveOperatorScope(target)
    } catch (error) {
      forgetOpen(input.stream, request)
      throw failedOpen(input.stream, error)
    }
    return {
      context: { ...base, operatorScope: scope },
      validateScope: () => sameOperatorScope(scope, options.resolveOperatorScope!(target)),
    }
  }

  async function admit(
    input: OpenInput,
    source: RegisteredSource,
    context: StreamContext | undefined,
    isCurrent: () => boolean,
    request: object,
  ): Promise<Admission> {
    let filter = input.filter
    if (source.authorize) {
      try {
        if (!context) throw new Error("This service cannot authorize the source")
        filter = await source.authorize(input.filter as never, context)
      } catch (error) {
        forgetOpen(input.stream, request)
        throw failedOpen(input.stream, error)
      }
    }
    const release =
      source.authorize && source.release ? () => source.release!(filter as never) : undefined
    if (!isCurrent()) {
      release?.()
      throw new StreamFailedError(input.stream, "The stream open was replaced or disposed")
    }
    return { filter, ...(release ? { release } : {}) }
  }

  function unguardedAdmission(input: OpenInput, isCurrent: () => boolean): Admission {
    if (!isCurrent())
      throw new StreamFailedError(input.stream, "The stream open was replaced or disposed")
    return { filter: input.filter }
  }

  function createReader(
    input: OpenInput,
    source: RegisteredSource,
    filter: unknown,
    context: StreamContext | undefined,
    signal: AbortSignal | undefined,
  ): Stream<Columns> {
    if (disposed) throw new StreamFailedError(input.stream, "The stream service is disposed")
    signal?.throwIfAborted()
    const anchor = input.anchor ? { anchor: input.anchor as never } : {}
    if ("kind" in source) {
      const scope = context?.operatorScope
      if (scope && scope.directories.length !== 1)
        throw new Error("Select one registered checkout to read host-backed data.")
      const directory =
        scope?.directories.length === 1 ? scope.directories[0]! : context?.projectDirectory
      const runtime = hostRuntime(directory ?? "")
      if (!runtime) throw new Error("The host is unavailable for this project")
      return openHostStream(source, {
        filter: filter as never,
        window: input.window,
        runtime: runtime as never,
        ...anchor,
      })
    }
    return openStream(options.pool, source, {
      filter: filter as never,
      order: input.order,
      window: input.window,
      transport: "copy",
      ...anchor,
    })
  }

  function installEntry(
    input: OpenInput,
    stream: Stream<Columns>,
    release: (() => void) | undefined,
    validateScope: Entry["validate"],
  ): Entry {
    const entry: Entry = {
      stream,
      seq: 0,
      busy: 1,
      lease: undefined,
      off: () => {},
      ...(release ? { release } : {}),
      ...(validateScope ? { validate: validateScope } : {}),
    }
    entry.off = stream.on("change", () => {
      entry.seq++
      if (entry.busy !== 0) return
      if (!entry.validate) {
        options.changed(input.stream, entry.seq)
        return
      }
      const seq = entry.seq
      if (validate(input.stream, entry) && streams.get(input.stream) === entry)
        options.changed(input.stream, seq)
    })
    streams.set(input.stream, entry)
    renew(input.stream, entry)
    if (entry.validate && options.watchOperatorScope)
      entry.offScope = options.watchOperatorScope(() => {
        if (streams.get(input.stream) !== entry) return
        if (validate(input.stream, entry)) return
        entry.seq++
        options.changed(input.stream, entry.seq)
      })
    return entry
  }

  async function awaitInitialFrame(
    input: OpenInput,
    entry: Entry,
    request: object,
    isCurrent: () => boolean,
    signal: AbortSignal | undefined,
  ) {
    const abort = () => {
      if (streams.get(input.stream) === entry) drop(input.stream)
    }
    signal?.addEventListener("abort", abort, { once: true })
    try {
      if (signal?.aborted) abort()
      await entry.stream.ready()
      if (!isCurrent())
        throw new StreamFailedError(input.stream, "The stream open was replaced or disposed")
      if (!validate(input.stream, entry))
        throw new StreamFailedError(
          input.stream,
          "The registered-project scope changed; reopen the stream",
        )
    } catch (error) {
      if (streams.get(input.stream) === entry) drop(input.stream)
      throw failedOpen(input.stream, error)
    } finally {
      signal?.removeEventListener("abort", abort)
      entry.busy--
      forgetOpen(input.stream, request)
    }
  }

  async function openWith(input: OpenInput, signal?: AbortSignal, target?: OperatorTarget) {
    if (disposed) throw new StreamFailedError(input.stream, "The stream service is disposed")
    signal?.throwIfAborted()
    drop(input.stream)
    const request = {}
    opening.set(input.stream, request)
    const isCurrent = () => !disposed && opening.get(input.stream) === request
    const source = sourceFor(input, request)
    const access = operatorAccess(input, source, target, request)
    const context = access.context && {
      ...access.context,
      assertOpenCurrent() {
        signal?.throwIfAborted()
        if (!isCurrent()) throw new Error("The stream open was replaced or disposed")
        if (!scopeIsCurrent(access.validateScope))
          throw new Error("The registered-project scope changed; reopen the stream")
      },
    }
    const admission = source.authorize
      ? await admit(input, source, context, isCurrent, request)
      : unguardedAdmission(input, isCurrent)
    let stream: Stream<Columns>
    try {
      stream = createReader(input, source, admission.filter, access.context, signal)
    } catch (error) {
      forgetOpen(input.stream, request)
      admission.release?.()
      throw error
    }
    const entry = installEntry(input, stream, admission.release, access.validateScope)
    await awaitInitialFrame(input, entry, request, isCurrent, signal)
    return frame(input.stream, entry)
  }
}

/**
 * Register the `Streams` RPC for one location. The reader pool is held through
 * `acquireReaderPool`, so the last location to release it (a reload, a closed project) closes
 * the workers; the streams close with the registration.
 */
export function registerStreams(
  ctx: Pick<Plugin.Context, "rpc">,
  options: {
    databasePath: string
    pool?: Pick<ReaderPool, "attach">
    leaseMs?: number
    context?: StreamContext
  },
) {
  return Effect.gen(function* () {
    const lease = yield* Effect.acquireRelease(
      Effect.sync(() => (options.pool ? undefined : acquireReaderPool(options.databasePath))),
      (held) => Effect.sync(() => held?.release()),
    )
    const pool = options.pool ?? lease!.pool
    let emit: ((stream: string, seq: number) => void) | undefined
    const service = createStreamsService({
      pool,
      changed: (stream, seq) => emit?.(stream, seq),
      ...(options.leaseMs ? { leaseMs: options.leaseMs } : {}),
      ...(options.context ? { context: options.context } : {}),
      resolveOperatorScope: (target) => {
        const read = options.context?.read
        if (!read) throw new Error("Operator access is unavailable")
        return resolveOperatorScope({ path: options.databasePath, read }, target)
      },
      watchOperatorScope: (changed) => {
        const offTables = databaseChanges.subscribeTables(options.databasePath, (tables) => {
          if (tables.has("lazers_projects") || tables.has("lazers_project_paths")) changed()
        })
        const offCores = subscribeCoreRegistry((path) => {
          if (path === undefined || canonicalPath(path) === canonicalPath(options.databasePath))
            changed()
        })
        return () => {
          offTables()
          offCores()
        }
      },
    })
    yield* Effect.acquireRelease(Effect.void, () => Effect.sync(() => service.dispose()))
    const run = <T>(work: (signal: AbortSignal) => T | Promise<T>) =>
      Effect.tryPromise({ try: async (signal) => work(signal), catch: (error) => error })
    const registration = yield* timedRpc(ctx.rpc).register(Streams, {
      open: (input, context) =>
        run((signal) => service.open(input, signal)).pipe(
          Effect.catch((error) =>
            error instanceof StreamFailedError
              ? Effect.fail(context.error("stream_failed", error.message, { stream: error.stream }))
              : Effect.die(error),
          ),
        ),
      openOperator: (input, context) => {
        const { target, ...request } = input
        return run((signal) => service.openOperator(request, target, signal)).pipe(
          Effect.catch((error) =>
            error instanceof StreamFailedError
              ? Effect.fail(context.error("stream_failed", error.message, { stream: error.stream }))
              : Effect.die(error),
          ),
        )
      },
      operatorScope: (input, context) =>
        run(() => service.operatorScope(input.target)).pipe(
          Effect.catch((error) =>
            Effect.fail(
              context.error(
                "operator_scope_failed",
                error instanceof Error ? error.message : String(error),
                { reason: error instanceof Error ? error.message : String(error) },
              ),
            ),
          ),
        ),
      slide: (input, context) =>
        failures(
          run(() => service.slide(input)),
          context,
        ),
      seek: (input, context) =>
        failures(
          run(() => service.seek(input)),
          context,
        ),
      read: (input, context) =>
        failures(
          run(() => service.read(input)),
          context,
        ),
      touch: (input) => Effect.sync(() => service.touch(input)),
      close: (input) => Effect.sync(() => service.close(input)),
    })
    emit = (stream, seq) =>
      void Effect.runPromise(registration.events.emit("changed", { stream, seq })).catch(() => {})
  })
}

type FailureContext = {
  error(type: "unknown_stream" | "stream_failed", message: string, data: { stream: string }): never
}
const failures = <T>(effect: Effect.Effect<T, unknown>, context: unknown) => {
  const c = context as FailureContext
  return effect.pipe(
    Effect.catch((error) =>
      error instanceof UnknownStreamError
        ? Effect.fail(c.error("unknown_stream", error.message, { stream: error.stream }) as never)
        : error instanceof StreamFailedError
          ? Effect.fail(c.error("stream_failed", error.message, { stream: error.stream }) as never)
          : Effect.die(error),
    ),
  ) as never
}
