// @ts-check
/* global task */

const sources = require("./radar-sources")

/**
 * Retained native stream leases for Rune panels. A lease is keyed by the server, directory,
 * operator scope, source and filter. Reads reuse its stream until the host expires it. The host
 * emits changed events without rows, so a matching event schedules one coalesced read.
 *
 * @param {WindowContext} ctx
 * @param {{visible?: () => boolean, columns?: Record<string, Record<string, string>>}=} [options]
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

  /** @param {string} base64 */
  async function bytesOf(base64) {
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
          const text = new TextDecoder().decode(
            bytes.subarray(base + offset, base + offset + length),
          )
          try {
            row[name] = type === "json" ? JSON.parse(text) : text
          } catch {
            row[name] = text
          }
        }
      }
      rows.push(row)
      if (Date.now() - started > 16) {
        await task.wait()
        started = Date.now()
      }
    }
    return rows
  }

  /** @param {any} lease @param {boolean} recover */
  async function requestFrame(lease, recover = true) {
    if (options.visible && !options.visible()) return []
    const { scope, source, filter, window, operatorTarget } = lease.request
    const method = lease.opened ? "read" : operatorTarget ? "openOperator" : "open"
    /** @type {any} */
    const input = lease.opened
      ? { stream: lease.id }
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
      const unknown = /unknown_stream|not found|expired/i.test(String(result.error || ""))
      if (recover && unknown) {
        lease.id = newID()
        lease.opened = false
        lease.lastSeq = undefined
        return requestFrame(lease, false)
      }
      throw new Error(result.error || "Radar stream is unavailable.")
    }
    if (lease.retired || leases.get(lease.key) !== lease) {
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
    const seq = result.json.output.seq
    if (typeof seq === "number" && seq === lease.lastSeq) return lease.rows
    const columnSet = /** @type {Record<string, Record<string, string>>} */ (
      options.columns ?? sources.columns
    )
    const decoded = await decodeFrame(result.json.output, columnSet[source])
    if (lease.retired || leases.get(lease.key) !== lease) return []
    lease.rows = decoded
    lease.lastSeq = seq
    return lease.rows
  }

  function newID() {
    return "rune-radar-" + Date.now().toString(36) + Math.random().toString(36).slice(2)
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
    if (lease.pending) return lease.pending
    lease.pending = requestFrame(lease).finally(() => {
      lease.pending = undefined
    })
    return lease.pending
  }

  /** @param {any} lease */
  function schedule(lease) {
    if (lease.readQueued || disposed || lease.retired || leases.get(lease.key) !== lease) return
    lease.readQueued = true
    task.delay(0.12, async () => {
      lease.readQueued = false
      if (disposed || lease.retired || leases.get(lease.key) !== lease) return
      try {
        const previous = lease.rows
        const rows = await read(lease.request)
        if (rows !== previous && !disposed && !lease.retired && leases.get(lease.key) === lease)
          lease.onChange?.(rows, lease.request.source, lease.request)
      } catch {
        /* the panel's next bounded refresh will surface the failure */
      }
    })
  }

  Server.OnEvent("rpc.lazers.streams.changed").Connect((/** @type {any} */ event) => {
    if (disposed) return
    const stream = event.data?.stream ?? event.data?.data?.stream
    if (!stream) return
    for (const lease of leases.values()) {
      if (lease.id !== stream || (event.serverId && lease.request.scope.server !== event.serverId))
        continue
      schedule(lease)
    }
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
      if (now - lease.lastTouch < 20_000) continue
      const { scope } = lease.request
      void Server.RpcAsync(
        "lazers.streams",
        "touch",
        { stream: lease.id },
        { server: scope.server, directory: scope.directory, timeout: 5 },
      )
        .then((result) => {
          if (result.ok) lease.lastTouch = Date.now()
          else schedule(lease)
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
    for (const lease of leases.values()) close(lease.request)
  }

  function dispose() {
    if (disposed) return
    disposed = true
    closeAll()
  }

  task.signal.addEventListener("abort", dispose, { once: true })

  return { read, close, closeAll, dispose }
}

module.exports = { createRadarStreamManager, sources }
