// @ts-check
/* global task */

const sources = require("./radar-sources")

/**
 * Retained native stream leases for Rune panels. A lease is keyed by the server, directory,
 * operator scope, source and filter. Reads reuse its stream until the host expires it. The host
 * emits changed events without rows, so a matching event schedules one coalesced read.
 *
 * ```
 * read(request) ─► open (first) ─► frame ─► rows, before, after
 *        changed event ─► 0.12 s ─► read ─► onChange(rows)
 *        every 20 s ─► touch ─► not alive ─► reopen at the same anchor
 *        events reconnect ─► read every lease once (events are live-only)
 * ```
 *
 * @param {WindowContext} ctx
 * @param {{visible?: () => boolean, columns?: Record<string, Record<string, string>>, canClose?: (request: any) => boolean}=} [options]
 */
function createRadarStreamManager(ctx, options = {}) {
  const { Server } = ctx.services
  /** @type {Map<string, any>} */
  const leases = new Map()
  let disposed = false
  let keepAliveStarted = false
  let keepAliveGeneration = 0
  /** @param {any} request */
  function keyOf(request) {
    return JSON.stringify([
      request.scope.server,
      request.scope.directory,
      request.operatorTarget ?? null,
      request.source,
      request.filter,
      request.window,
      request.order ?? null,
      request.anchor ?? null,
      request.viewKey ?? null,
    ])
  }

  /**
   * The frame's bytes. Rune's engine decodes base64 itself in well under a millisecond; indexing
   * the decoded string a byte at a time costs it tens of milliseconds for a small frame and
   * grows with the square of the frame, so that loop is only for a host without the built-in.
   * @param {string} base64
   */
  async function bytesOf(base64) {
    const decode = /** @type {any} */ (Uint8Array).fromBase64
    if (typeof decode === "function")
      return /** @type {Uint8Array} */ (decode.call(Uint8Array, base64))
    const binary = atob(base64)
    const bytes = new Uint8Array(binary.length)
    let started = Date.now()
    for (let index = 0; index < binary.length; index++) {
      bytes[index] = binary.charCodeAt(index)
      if (index % 4096 === 4095 && Date.now() - started > 16) {
        await task.wait()
        started = Date.now()
      }
    }
    return bytes
  }
  const text = new TextDecoder()

  /** `-1` is the frame's "more": rows remain, uncounted. @param {number} value */
  const edge = (value) => (value < 0 ? "more" : value)

  /** @param {any} frame @param {Record<string,string>} columns */
  async function decodeFrame(frame, columns) {
    const bytes = await bytesOf(frame.data)
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const count = view.getUint32(0, true)
    const names = Object.keys(columns)
    /** @param {number} value */
    const align = (value) => (value + 7) & ~7
    /** @type {any[]} */
    const rows = []
    let started = Date.now()
    for (let rowIndex = 0; rowIndex < count; rowIndex++) {
      const base = view.getUint32(32 + rowIndex * 4, true)
      const slots = align(Math.ceil(names.length / 8))
      /** @type {any} */
      const row = {}
      for (let columnIndex = 0; columnIndex < names.length; columnIndex++) {
        const name = names[columnIndex]
        if ((bytes[base + (columnIndex >> 3)] & (1 << (columnIndex & 7))) !== 0) {
          row[name] = null
          continue
        }
        const slot = base + slots + columnIndex * 8
        const type = columns[name]
        if (type === "int") row[name] = Number(view.getBigInt64(slot, true))
        else if (type === "float") row[name] = view.getFloat64(slot, true)
        else if (type === "bool") row[name] = bytes[slot] !== 0
        else {
          const offset = view.getUint32(slot, true)
          const length = view.getUint32(slot + 4, true)
          const cell = text.decode(bytes.subarray(base + offset, base + offset + length))
          try {
            row[name] = type === "json" ? JSON.parse(cell) : cell
          } catch {
            row[name] = cell
          }
        }
      }
      rows.push(row)
      if (Date.now() - started > 16) {
        await task.wait()
        started = Date.now()
      }
    }
    return {
      rows,
      before: edge(view.getFloat64(16, true)),
      after: edge(view.getFloat64(24, true)),
    }
  }

  /**
   * The columns of a frame: a one-row window also carries the source's detail columns.
   * @param {string} source @param {number} window
   */
  function columnsOf(source, window) {
    const columnSet = /** @type {Record<string, Record<string, string>>} */ (
      options.columns ?? sources.columns
    )
    const detail = /** @type {Record<string, Record<string, string>>} */ (sources.details)[source]
    return window === 1 && detail && !options.columns
      ? { ...columnSet[source], ...detail }
      : columnSet[source]
  }

  /** @param {any} lease */
  const current = (lease) => !lease.retired && leases.get(lease.key) === lease

  /** @param {any} lease @param {{method: string, input: any}=} move @param {boolean} recover */
  async function requestFrame(lease, move, recover = true) {
    if (options.visible && !options.visible()) return []
    const { scope, source, filter, window, operatorTarget } = lease.request
    const method = lease.opened
      ? (move?.method ?? "read")
      : operatorTarget
        ? "openOperator"
        : "open"
    /** @type {any} */
    const input = lease.opened
      ? { stream: lease.id, ...(move?.input ?? {}) }
      : {
          stream: lease.id,
          source,
          filter,
          order:
            lease.request.order ??
            (source === "radar.workload" || source === "radar.scheduler" ? "key" : "recent"),
          window,
        }
    if (!lease.opened && operatorTarget) input.target = operatorTarget
    if (!lease.opened && (lease.anchor ?? lease.request.anchor))
      input.anchor = lease.anchor ?? lease.request.anchor
    const result = await Server.RpcAsync("lazers.streams", method, input, {
      server: scope.server,
      directory: scope.directory,
      timeout: 12,
    })
    if (!result.ok || !result.json || !("output" in result.json)) {
      const unknown = /unknown_stream|not found|expired|is not open/i.test(
        String(result.error || ""),
      )
      if (recover && unknown && current(lease)) {
        lease.id = newID()
        lease.opened = false
        lease.lastSeq = undefined
        return requestFrame(lease, undefined, false)
      }
      throw new Error(result.error || "Radar stream is unavailable.")
    }
    if (!current(lease)) {
      if (options.canClose?.(lease.request) !== false)
        await Server.RpcAsync(
          "lazers.streams",
          "close",
          { stream: lease.id },
          { server: scope.server, directory: scope.directory, timeout: 5 },
        ).catch(() => {})
      return []
    }
    lease.opened = true
    lease.anchor = result.json.output.anchor ?? lease.request.anchor
    lease.lastTouch = Date.now()
    lease.error = undefined
    const seq = result.json.output.seq
    if (typeof seq === "number" && seq === lease.lastSeq) return lease.rows
    const decoded = await decodeFrame(result.json.output, columnsOf(source, window))
    if (!current(lease)) return []
    lease.rows = decoded.rows
    lease.before = decoded.before
    lease.after = decoded.after
    lease.loaded = true
    lease.lastSeq = seq
    return lease.rows
  }

  function newID() {
    return "rune-radar-" + Date.now().toString(36) + Math.random().toString(36).slice(2)
  }

  /** @param {any} lease @param {{method: string, input: any}=} move */
  function pull(lease, move) {
    if (lease.pending) return lease.pending
    lease.pending = requestFrame(lease, move)
      .catch((/** @type {unknown} */ cause) => {
        if (current(lease)) lease.error = cause instanceof Error ? cause : new Error(String(cause))
        throw cause
      })
      .finally(() => {
        lease.pending = undefined
      })
    return lease.pending
  }

  /** @param {any} request @param {((rows: any[], source: string, request: any) => void)=} onChange */
  async function read(request, onChange) {
    if (disposed || (options.visible && !options.visible())) {
      if (options.visible && !options.visible()) closeAll()
      return []
    }
    const key = keyOf(request)
    let lease = leases.get(key)
    if (!lease) {
      lease = {
        id: newID(),
        key,
        request,
        rows: [],
        before: 0,
        after: 0,
        loaded: false,
        error: undefined,
        lastTouch: 0,
        pending: undefined,
        onChange,
        opened: false,
        retired: false,
      }
      leases.set(key, lease)
    } else if (onChange) lease.onChange = onChange
    if (!keepAliveStarted) {
      keepAliveStarted = true
      const generation = ++keepAliveGeneration
      task.delay(20, () => keepAlive(generation))
    }
    return pull(lease)
  }

  /** @param {any} lease */
  function schedule(lease) {
    if (lease.readQueued || disposed || !current(lease)) return
    lease.readQueued = true
    task.delay(0.12, async () => {
      lease.readQueued = false
      if (disposed || !current(lease)) return
      const previous = lease.rows
      const failed = lease.error
      try {
        const rows = await read(lease.request)
        if ((rows !== previous || failed) && !disposed && current(lease))
          lease.onChange?.(rows, lease.request.source, lease.request)
      } catch {
        // The lease keeps its last rows and records the failure; its owner reads both.
        if (!disposed && current(lease))
          lease.onChange?.(lease.rows, lease.request.source, lease.request)
      }
    })
  }

  Server.OnEvent("rpc.lazers.streams.changed", { allServers: true }).Connect(
    (/** @type {any} */ event) => {
      if (disposed) return
      const stream = event.data?.stream ?? event.data?.data?.stream
      if (!stream) return
      for (const lease of leases.values()) {
        if (
          lease.id !== stream ||
          (event.serverId && lease.request.scope.server !== event.serverId)
        )
          continue
        schedule(lease)
      }
    },
  )
  // Events are live-only: after the connection returns every lease may have missed a change.
  Server.Connected?.Connect((/** @type {boolean} */ up) => {
    if (disposed || !up) return
    for (const lease of leases.values()) if (lease.opened) schedule(lease)
  })

  /** @param {number} generation */
  function keepAlive(generation) {
    if (disposed || generation !== keepAliveGeneration) return
    if (leases.size === 0) {
      keepAliveStarted = false
      return
    }
    if (options.visible && !options.visible()) {
      closeAll()
      return
    }
    const now = Date.now()
    for (const lease of leases.values()) {
      // A lease whose open failed tries again here, as the Solid client does on its lease tick.
      if (!lease.opened) {
        if (lease.error) schedule(lease)
        continue
      }
      if (now - lease.lastTouch < 20_000) continue
      const { scope } = lease.request
      void Server.RpcAsync(
        "lazers.streams",
        "touch",
        { stream: lease.id },
        { server: scope.server, directory: scope.directory, timeout: 5 },
      )
        .then((result) => {
          if (!current(lease)) return
          // The server answers a lapsed or unknown lease with `alive: false`: reopen it where it was.
          if (result.ok && result.json?.output?.alive !== false) lease.lastTouch = Date.now()
          else {
            if (result.ok) {
              lease.id = newID()
              lease.opened = false
              lease.lastSeq = undefined
            }
            schedule(lease)
          }
        })
        .catch(() => schedule(lease))
    }
    task.delay(20, () => keepAlive(generation))
  }
  /** @param {any} request */
  function close(request) {
    const key = keyOf(request)
    const lease = leases.get(key)
    if (!lease) return
    lease.retired = true
    leases.delete(key)
    const { scope } = lease.request
    if (options.canClose?.(lease.request) !== false)
      void Server.RpcAsync(
        "lazers.streams",
        "close",
        { stream: lease.id },
        { server: scope.server, directory: scope.directory, timeout: 5 },
      ).catch(() => {})
    if (leases.size === 0) {
      keepAliveStarted = false
      keepAliveGeneration++
    }
  }

  function closeAll() {
    for (const lease of [...leases.values()]) close(lease.request)
  }

  /** @param {(request: any) => boolean} predicate */
  function closeWhere(predicate) {
    for (const lease of [...leases.values()]) {
      if (predicate(lease.request)) close(lease.request)
    }
  }

  /**
   * What a lease holds now: its rows, the rows outside its window and its last failure.
   * @param {any} request
   * @returns {{rows: any[], before: number | "more", after: number | "more", loaded: boolean, error: Error | undefined} | undefined}
   */
  function info(request) {
    const lease = leases.get(keyOf(request))
    return lease
      ? {
          rows: lease.rows,
          before: lease.before,
          after: lease.after,
          loaded: lease.loaded,
          error: lease.error,
        }
      : undefined
  }

  /**
   * Move an open lease's window; its owner hears the new rows through `onChange`.
   * @param {any} request @param {{method: string, input: any}} step
   */
  async function move(request, step) {
    const lease = leases.get(keyOf(request))
    if (!lease?.opened || disposed) return
    try {
      if (lease.pending) await lease.pending.catch(() => {})
      if (!current(lease)) return
      await pull(lease, step)
    } catch {
      // Recorded on the lease.
    }
    if (!disposed && current(lease))
      lease.onChange?.(lease.rows, lease.request.source, lease.request)
  }

  function dispose() {
    if (disposed) return
    disposed = true
    closeAll()
  }

  task.signal.addEventListener("abort", dispose, { once: true })

  return {
    read,
    close,
    closeAll,
    closeWhere,
    info,
    /** @param {any} request @param {number} delta */
    slide: (request, delta) => move(request, { method: "slide", input: { delta } }),
    /** @param {any} request @param {any} anchor */
    seek: (request, anchor) => move(request, { method: "seek", input: { anchor } }),
    dispose,
  }
}

module.exports = { createRadarStreamManager, sources }
