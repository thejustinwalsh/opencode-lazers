import { openTaskInspection } from "./xstate-inspection-watch.ts"
import {
  inspectionEnvelope,
  sanitizeInspectionContext,
  sanitizeInspectionEvent,
} from "./xstate-inspector.ts"
import type { InspectorStatus } from "./xstate-inspector-contract.ts"

type Options = { databasePath: string; projectDirectory: string }
type ActiveInspection = {
  inspection: ReturnType<typeof openTaskInspection>
  socket: WebSocket
  controller: AbortController
}

function connect(socket: WebSocket, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timeout)
      socket.removeEventListener("open", opened)
      socket.removeEventListener("error", failed)
      socket.removeEventListener("close", failed)
      signal.removeEventListener("abort", stopped)
      if (error) reject(error)
      else resolve()
    }
    const opened = () => finish()
    const failed = () => finish(new Error("Could not connect to the Stately relay."))
    const stopped = () => finish(new Error("Inspection stopped."))
    const timeout = setTimeout(
      () => finish(new Error("Stately relay connection timed out.")),
      5_000,
    )
    socket.addEventListener("open", opened)
    socket.addEventListener("error", failed)
    socket.addEventListener("close", failed)
    signal.addEventListener("abort", stopped, { once: true })
  })
}

/** One opt-in, read-only Stately watcher per native project core. */
export class XStateInspectorManager {
  private active?: ActiveInspection
  private current: InspectorStatus = {
    enabled: false,
    sessionID: null,
    taskID: null,
    taskRef: null,
    relayURL: null,
    connection: "stopped",
    error: null,
  }

  constructor(private readonly options: Options) {}

  status(): InspectorStatus {
    return { ...this.current }
  }

  async start(input: {
    sessionID: string
    taskReference: string
    relayURL: string
  }): Promise<InspectorStatus> {
    if (this.active) return this.status()
    const endpoint = new URL(input.relayURL)
    if (endpoint.protocol !== "ws:" && endpoint.protocol !== "wss:")
      throw new Error("Relay URL must use ws:// or wss://")
    const inspection = openTaskInspection(
      this.options.databasePath,
      input.taskReference,
      this.options.projectDirectory,
    )
    let socket: WebSocket
    try {
      socket = new WebSocket(endpoint)
    } catch (error) {
      inspection.close()
      throw error
    }
    const active = { inspection, socket, controller: new AbortController() }
    this.active = active
    this.current = {
      enabled: true,
      sessionID: input.sessionID,
      taskID: inspection.taskID,
      taskRef: input.taskReference,
      relayURL: endpoint.href,
      connection: "connecting",
      error: null,
    }
    try {
      await connect(socket, active.controller.signal)
      if (this.active !== active) return this.status()
      const lost = () => this.finish(active, new Error("Stately relay disconnected."))
      socket.addEventListener("close", lost, { once: true })
      socket.addEventListener("error", lost, { once: true })
      const { createInspector } = await import("@statelyai/inspect")
      if (this.active !== active) return this.status()
      const inspector = createInspector(
        {
          send: (event) => {
            if (socket.readyState !== WebSocket.OPEN) throw new Error("Stately relay disconnected.")
            socket.send(JSON.stringify(event))
          },
        },
        {
          sanitizeEvent: sanitizeInspectionEvent,
          sanitizeContext: sanitizeInspectionContext,
          serialize: inspectionEnvelope,
        },
      )
      inspection.watch(inspector, { onError: (error) => this.finish(active, error) })
      this.current = { ...this.current, connection: "running" }
    } catch (error) {
      this.finish(active, error)
    }
    return this.status()
  }

  stop(): InspectorStatus {
    if (this.active) this.finish(this.active)
    else this.current = { ...this.current, enabled: false, connection: "stopped", error: null }
    return this.status()
  }

  dispose() {
    this.stop()
  }

  private finish(active: ActiveInspection, error?: unknown) {
    if (this.active !== active) return
    this.active = undefined
    active.controller.abort()
    active.inspection.close()
    active.socket.close()
    this.current = {
      ...this.current,
      enabled: false,
      connection: error === undefined ? "stopped" : "error",
      error: error === undefined ? null : error instanceof Error ? error.message : String(error),
    }
  }
}
