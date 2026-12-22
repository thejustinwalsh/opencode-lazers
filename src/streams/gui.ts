import { readFrame, type Columns, type Row } from "./frame.ts"
import { type StreamAnchorInput, type StreamFrame } from "./contract.ts"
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

export const base64ToBytes = (text: string): Uint8Array => {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

let counter = 0
const newStreamID = () =>
  `g${Date.now().toString(36)}${(counter++).toString(36)}${Math.random().toString(36).slice(2, 8)}`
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
 * Open, decode and close a single window for on-demand reads.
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
