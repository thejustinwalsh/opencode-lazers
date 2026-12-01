import { batch, createEffect, createSignal, onCleanup, type Accessor } from "solid-js"
import { readFrame, type Columns, type Row } from "./frame.ts"
import { STREAM_LEASE_MS, type StreamAnchorInput, type StreamFrame } from "./contract.ts"
import { streamColumns, type SourceRef } from "./source.ts"

/**
 * The GUI's stream client: the same contract as the server's (`open`, `slide`, `seek`, `change`,
 * `close`, a window in items) over plugin RPC on the copy tier. The frame arrives as base64 text
 * (plugin RPC is JSON), is decoded to the frame layout once, and rows are read from it lazily.
 */
export type GuiStreamOptions<F> = {
  filter: F
  order: string
  window: number
  anchor?: StreamAnchorInput
}

export type ChangedEvent = { stream: string; seq: number } | "disconnected" | "resync"

/** What the stream needs from the server; `rpcStreamsTransport` is the plugin RPC one. */
export type StreamsTransport = {
  open(input: {
    stream: string
    source: string
    filter: unknown
    order: string
    window: number
    anchor?: StreamAnchorInput
  }): Promise<StreamFrame>
  slide(stream: string, delta: number): Promise<StreamFrame>
  seek(stream: string, anchor: StreamAnchorInput): Promise<StreamFrame>
  read(stream: string): Promise<StreamFrame>
  touch(stream: string): Promise<{ alive: boolean }>
  close(stream: string): Promise<void>
  /** Pushed notifications, including loss and resubscription of the event stream. */
  onChanged(listener: (event: ChangedEvent) => void): () => void
}

export type GuiStream<C extends Columns> = {
  items: Accessor<readonly Row<C>[]>
  before: Accessor<number | "more">
  after: Accessor<number | "more">
  revision: Accessor<number>
  /** The last failure, cleared by the next frame. */
  error: Accessor<Error | undefined>
  /** The first frame of the current options has arrived; false again while a reopen is pending. */
  loaded: Accessor<boolean>
  /** A frame is loaded and event delivery has not lapsed since its last successful refresh. */
  fresh: Accessor<boolean>
  /** Move the window by items; the new frame replaces `items`. */
  slide(delta: number): void
  seek(anchor: StreamAnchorInput): void
}

export const base64ToBytes = (text: string): Uint8Array => {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

const failureType = (error: unknown) =>
  typeof error === "object" && error !== null && "type" in error
    ? String((error as { type: unknown }).type)
    : undefined

let counter = 0
const newStreamID = () =>
  `g${Date.now().toString(36)}${(counter++).toString(36)}${Math.random().toString(36).slice(2, 8)}`

/**
 * A reactive stream. It opens when its owner runs, reopens when `options()` changes, closes on
 * cleanup, and reopens by itself if the server lost the stream (a restart, a lapsed lease).
 */
export function createStream<F, C extends Columns>(
  connectionTransport: StreamsTransport | Accessor<StreamsTransport>,
  source: SourceRef<F, C>,
  options: () => GuiStreamOptions<F>,
): GuiStream<C> {
  const [items, setItems] = createSignal<readonly Row<C>[]>([])
  const [before, setBefore] = createSignal<number | "more">(0)
  const [after, setAfter] = createSignal<number | "more">(0)
  const [revision, setRevision] = createSignal(0)
  const [error, setError] = createSignal<Error | undefined>(undefined)
  const [loaded, setLoaded] = createSignal(false)
  const [fresh, setFresh] = createSignal(false)
  let previousTransport: StreamsTransport | undefined
  let controls: { slide(delta: number): void; seek(anchor: StreamAnchorInput): void } | undefined
  onCleanup(() => {
    batch(() => {
      setItems([])
      setBefore(0)
      setAfter(0)
      setRevision(0)
      setError(undefined)
      setLoaded(false)
      setFresh(false)
    })
  })

  createEffect(() => {
    const transport =
      typeof connectionTransport === "function" ? connectionTransport() : connectionTransport
    const opts = options()
    setLoaded(false)
    if (previousTransport && previousTransport !== transport) {
      batch(() => {
        setItems([])
        setBefore(0)
        setAfter(0)
        setRevision(0)
        setError(undefined)
      })
    }
    previousTransport = transport
    const columns = streamColumns(source, opts.window)
    type Opening = {
      stream: string
      applied: number
      anchor: StreamAnchorInput
      opened: boolean
      openPending: boolean
      failed: boolean
      needsPostOpenRead: boolean
      retired: boolean
    }
    let current: Opening | undefined
    let closed = false
    // A request issued before a lost subscription cannot confirm coverage for its replacement.
    let connection: object | undefined = {}

    const currentOpening = (opening: Opening) => !closed && current === opening && !opening.retired

    const retire = (opening: Opening) => {
      opening.retired = true
      void transport.close(opening.stream).catch(() => {})
    }

    const apply = (opening: Opening, frame: StreamFrame) => {
      if (frame.seq <= opening.applied) return
      const bytes = base64ToBytes(frame.data)
      const decoded = readFrame(bytes.buffer, bytes.byteOffset, columns)
      opening.applied = frame.seq
      if (frame.anchor) opening.anchor = frame.anchor
      setItems(Array.from({ length: decoded.header.count }, (_, i) => decoded.row(i) as Row<C>))
      setBefore(decoded.header.before)
      setAfter(decoded.header.after)
      setRevision(decoded.header.revision)
      setLoaded(true)
    }

    const confirm = (opening: Opening, requested: typeof connection) => {
      if (!requested || requested !== connection) return
      // The server may return the already-applied frame if nothing changed.
      opening.failed = false
      setError(undefined)
      setFresh(true)
    }

    const guard = async (opening: Opening, call: () => Promise<StreamFrame>) => {
      const requested = connection
      try {
        const frame = await call()
        if (!currentOpening(opening)) {
          retire(opening)
          return
        }
        batch(() => {
          apply(opening, frame)
          confirm(opening, requested)
        })
        if (opening.needsPostOpenRead && connection) {
          opening.needsPostOpenRead = false
          readChanged(opening)
        }
      } catch (failure) {
        if (!currentOpening(opening)) {
          retire(opening)
          return
        }
        opening.failed = true
        if (failureType(failure) === "unknown_stream" && opening.opened) start(opening.anchor)
        else
          setError(
            failure instanceof Error
              ? failure
              : new Error(String((failure as { message?: unknown })?.message ?? failure)),
          )
      }
    }

    const start = (anchor: StreamAnchorInput) => {
      const previous = current
      const opening: Opening = {
        stream: newStreamID(),
        applied: -1,
        anchor,
        opened: false,
        openPending: true,
        failed: false,
        needsPostOpenRead: false,
        retired: false,
      }
      current = opening
      setLoaded(false)
      setFresh(false)
      if (previous) retire(previous)
      void guard(opening, async () => {
        try {
          const frame = await transport.open({
            stream: opening.stream,
            source: source.name,
            filter: opts.filter,
            order: opts.order,
            window: opts.window,
            anchor: opening.anchor,
          })
          opening.opened = true
          return frame
        } finally {
          opening.openPending = false
        }
      })
    }

    controls = {
      slide: (delta) => {
        const opening = current
        if (opening?.opened) void guard(opening, () => transport.slide(opening.stream, delta))
      },
      seek: (anchor) => {
        const opening = current
        if (!opening?.opened) return
        void guard(opening, () => transport.seek(opening.stream, anchor))
      },
    }
    const readChanged = (opening: Opening) => {
      void guard(opening, () => transport.read(opening.stream))
    }
    const resync = (opening: Opening | undefined) => {
      connection = {}
      setFresh(false)
      if (!opening) return
      if (opening.opened) {
        opening.needsPostOpenRead = false
        readChanged(opening)
      } else if (opening.openPending) opening.needsPostOpenRead = true
      else start(opening.anchor)
    }
    const off = transport.onChanged((event) => {
      const opening = current
      if (event === "disconnected") {
        connection = undefined
        setFresh(false)
        return
      }
      if (event === "resync") return resync(opening)
      if (opening?.opened && event.stream === opening.stream && event.seq > opening.applied)
        readChanged(opening)
    })
    const lease = setInterval(() => {
      const opening = current
      if (!opening) return
      if (!opening.opened) {
        if (opening.failed) start(opening.anchor)
        return
      }
      transport.touch(opening.stream).then(
        (reply) => {
          if (currentOpening(opening) && !reply.alive) start(opening.anchor)
        },
        () => {},
      )
    }, STREAM_LEASE_MS / 3)
    start(opts.anchor ?? "head")
    onCleanup(() => {
      closed = true
      off()
      clearInterval(lease)
      if (controls) controls = undefined
      if (current) retire(current)
      current = undefined
    })
  })

  return {
    items,
    before,
    after,
    revision,
    error,
    loaded,
    fresh,
    slide: (delta) => controls?.slide(delta),
    seek: (anchor) => controls?.seek(anchor),
  }
}

type CallOptions = { signal: AbortSignal; location?: { directory: string } }
type RpcCall<I, O> = (input: I, options: CallOptions) => Promise<O>
/** The shape of `ctx.client.rpc(Streams)` that the transport uses. */
export type StreamsRpc = {
  open: RpcCall<Parameters<StreamsTransport["open"]>[0], StreamFrame>
  slide: RpcCall<{ stream: string; delta: number }, StreamFrame>
  seek: RpcCall<{ stream: string; anchor: StreamAnchorInput }, StreamFrame>
  read: RpcCall<{ stream: string }, StreamFrame>
  touch: RpcCall<{ stream: string }, { alive: boolean }>
  close: RpcCall<{ stream: string }, { closed: boolean }>
  events: {
    subscribe(
      name: "changed",
      options: { signal: AbortSignal },
    ): AsyncIterable<{ data: { stream: string; seq: number } }>
  }
}

/** Plugin RPC as a stream transport. Events are live-only, so a lost subscription resyncs. */
export function rpcStreamsTransport(
  rpc: () => StreamsRpc,
  signal: AbortSignal,
  options: {
    resubscribeMs?: number
    /** The location whose service holds the streams; every call of a stream goes to the same one. */
    location?: { directory: string }
    /** Asked before a stream opens; a location that is not loaded must not be booted by a read. */
    ready?: () => Promise<boolean>
    /** Confirm a location-bound call can still target its original endpoint. */
    admit?: () => Promise<boolean>
    /** A retired endpoint has already released its leases; do not reopen it to close them. */
    canClose?: () => boolean
  } = {},
): StreamsTransport {
  const call = (extra: { signal: AbortSignal } = { signal }): CallOptions =>
    options.location ? { ...extra, location: options.location } : extra
  /** Open streams only: `open` starts a lifetime, `close` ends it, and no other call makes one. */
  const streams = new Map<string, { controller: AbortController; signal: AbortSignal }>()
  const openSignal = (stream: string) => {
    signal.throwIfAborted()
    let lifetime = streams.get(stream)
    if (!lifetime) {
      const controller = new AbortController()
      lifetime = { controller, signal: AbortSignal.any([signal, controller.signal]) }
      streams.set(stream, lifetime)
    }
    return lifetime.signal
  }
  const streamSignal = (stream: string) => {
    signal.throwIfAborted()
    const lifetime = streams.get(stream)
    if (!lifetime) throw new DOMException("Stream is closed", "AbortError")
    return lifetime.signal
  }
  const invoke = async <T>(lifetime: AbortSignal, send: (options: CallOptions) => Promise<T>) => {
    if (options.admit && !(await options.admit())) throw new Error("The location is not loaded")
    lifetime.throwIfAborted()
    const reply = await send(call({ signal: lifetime }))
    lifetime.throwIfAborted()
    return reply
  }
  const listeners = new Set<(event: ChangedEvent) => void>()
  let subscription: AbortController | undefined
  let delivery: "initial" | "subscribed" | "disconnected" = "initial"
  const emit = (event: ChangedEvent) => {
    for (const listener of [...listeners]) listener(event)
  }
  const subscribed = () => {
    const resync = delivery !== "initial"
    delivery = "subscribed"
    if (resync) emit("resync")
  }
  const disconnected = () => {
    if (delivery === "disconnected") return
    delivery = "disconnected"
    emit("disconnected")
  }
  const listen = async (controller: AbortController) => {
    const lifetime = AbortSignal.any([signal, controller.signal])
    const ended = () => listeners.clear()
    signal.addEventListener("abort", ended, { once: true })
    try {
      while (!lifetime.aborted && listeners.size > 0) {
        try {
          const source = rpc().events.subscribe("changed", { signal: lifetime })
          // A stream opened before the first subscription needs no resync; after a loss every one does.
          subscribed()
          for await (const event of source) {
            if (lifetime.aborted) break
            emit(event.data)
          }
        } catch {
          // Resubscribe below; the first frame after it resyncs every stream.
        }
        if (lifetime.aborted) break
        disconnected()
        await new Promise<void>((resolve) => {
          const finish = () => {
            clearTimeout(timer)
            lifetime.removeEventListener("abort", finish)
            resolve()
          }
          const timer = setTimeout(finish, options.resubscribeMs ?? 1_000)
          lifetime.addEventListener("abort", finish, { once: true })
          if (lifetime.aborted) finish()
        })
      }
    } finally {
      signal.removeEventListener("abort", ended)
      if (subscription === controller) subscription = undefined
    }
  }
  return {
    open: async (input) => {
      const lifetime = openSignal(input.stream)
      if (options.ready && !(await options.ready())) throw new Error("The location is not loaded")
      return invoke(lifetime, (at) => rpc().open(input, at))
    },
    slide: async (stream, delta) =>
      invoke(streamSignal(stream), (at) => rpc().slide({ stream, delta }, at)),
    seek: async (stream, anchor) =>
      invoke(streamSignal(stream), (at) => rpc().seek({ stream, anchor }, at)),
    read: async (stream) => invoke(streamSignal(stream), (at) => rpc().read({ stream }, at)),
    touch: async (stream) => invoke(streamSignal(stream), (at) => rpc().touch({ stream }, at)),
    close: async (stream) => {
      streams.get(stream)?.controller.abort()
      streams.delete(stream)
      if (options.canClose?.() === false) return
      if (options.admit && !(await options.admit())) return
      if (options.canClose?.() === false) return
      await rpc().close({ stream }, call({ signal: AbortSignal.timeout(5_000) }))
    },
    onChanged(listener) {
      if (signal.aborted) return () => {}
      listeners.add(listener)
      if (delivery === "disconnected") listener("disconnected")
      if (!subscription || subscription.signal.aborted) {
        subscription = new AbortController()
        void listen(subscription)
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) subscription?.abort()
      }
    },
  }
}

/**
 * One window of a source read once: open, decode, close. For a caller that is not a Solid owner
 * (a controller that loads a list on demand); a panel list uses `createStream`.
 */
export async function readWindow<F, C extends Columns>(
  transport: StreamsTransport,
  source: SourceRef<F, C>,
  options: GuiStreamOptions<F>,
): Promise<Array<Record<string, unknown>>> {
  const stream = newStreamID()
  try {
    const frame = await transport.open({
      stream,
      source: source.name,
      filter: options.filter,
      order: options.order,
      window: options.window,
      ...(options.anchor ? { anchor: options.anchor } : {}),
    })
    const bytes = base64ToBytes(frame.data)
    const decoded = readFrame(bytes.buffer, bytes.byteOffset, streamColumns(source, options.window))
    return Array.from({ length: decoded.header.count }, (_, index) => {
      const row = decoded.row(index) as Record<string, unknown>
      return Object.fromEntries(
        Object.keys(streamColumns(source, options.window)).map((name) => [name, row[name]]),
      )
    })
  } finally {
    await transport.close(stream).catch(() => {})
  }
}
