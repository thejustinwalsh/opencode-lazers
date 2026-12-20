import { Database } from "bun:sqlite"
import { realpathSync } from "node:fs"
import { databaseChanges } from "../database-events.ts"
import { globalSettingsIn } from "../projects/settings.ts"
import {
  INSPECTION_INSTANCE_LIMIT,
  inspectionDefinitions,
  inspectionTables,
  readInspectionInstances,
} from "./xstate-inspection-inventory.ts"
import {
  inspectionEventTables,
  inspectionEventWatermark,
  readInspectionEvents,
  type InspectionEventCursor,
} from "./xstate-inspection-events.ts"
import { startInspectionRelay } from "./xstate-inspection-relay.ts"
import {
  inspectionEnvelope,
  sanitizeInspectionContext,
  sanitizeInspectionEvent,
} from "./xstate-inspector.ts"
import type { InspectorStatus } from "./xstate-inspector-contract.ts"
import type { createInspector, StatelyInspectionEvent } from "@statelyai/inspect"

type Options = {
  databasePath: string
  projectDirectory: string
  enabled?: boolean
  generation?: string
}
type Definition = ReturnType<typeof inspectionDefinitions>[number]
type Instance = ReturnType<typeof readInspectionInstances>[number]
type Catalog = {
  definitions: Definition[]
  instances: Instance[]
  limitPerMachinePerProject: number
}
type Relay = ReturnType<typeof startInspectionRelay>
type Run = {
  database: Database
  definitions: Definition[]
  instances: Map<string, Instance>
  actorMessages: Map<string, string>
  snapshotMessages: Map<string, string>
  inspector: ReturnType<typeof createInspector>
  relay?: Relay
  unsubscribe?: () => void
  pending?: ReturnType<typeof setTimeout>
  dataVersion?: number
  fallback?: ReturnType<typeof setInterval>
  cursor?: InspectionEventCursor
}

const disabled = (): InspectorStatus => ({
  enabled: false,
  connection: "stopped",
  inspectorURL: null,
  machineCount: 0,
  error: null,
})

/** All project cores sharing a physical database have one opt-in developer service. */
class InspectionService {
  readonly projects = new Map<string, number>()
  private run?: Run
  private current = disabled()
  private generation = 0
  private starting?: Promise<InspectorStatus>
  private unsubscribePreference?: () => void
  private preferred = false
  private retired = false

  constructor(
    private readonly databasePath: string,
    readonly codeGeneration: string | undefined,
  ) {}

  observePreference(enabled: boolean) {
    if (this.unsubscribePreference) return
    this.preferred = enabled
    this.unsubscribePreference = databaseChanges.subscribeTables(this.databasePath, (tables) => {
      if (!tables.has("lazers_settings")) return
      const database = new Database(this.databasePath, { readonly: true })
      try {
        const next = globalSettingsIn(database).developerMode
        if (next === this.preferred) return
        this.preferred = next
        if (next) void this.start()
        else this.stop()
      } finally {
        database.close()
      }
    })
    if (enabled) void this.start()
  }

  dispose() {
    this.retired = true
    this.unsubscribePreference?.()
    this.unsubscribePreference = undefined
    this.stop()
  }

  get status(): InspectorStatus {
    return {
      ...this.current,
      enabled: this.current.enabled || (this.current.connection === "error" && this.preferred),
    }
  }

  start(): Promise<InspectorStatus> {
    if (this.retired) return Promise.resolve(this.status)
    if (this.run) return Promise.resolve(this.status)
    if (this.starting) return this.starting
    const generation = ++this.generation
    this.current = { ...disabled(), enabled: true, connection: "connecting" }
    const start = this.open(generation)
    this.starting = start
    return start.finally(() => {
      if (this.starting === start) this.starting = undefined
    })
  }

  private async open(generation: number): Promise<InspectorStatus> {
    let database: Database | undefined
    try {
      const { createInspector } = await import("@statelyai/inspect")
      if (generation !== this.generation) return this.status
      database = new Database(this.databasePath, { readonly: true })
      const definitions = [...inspectionDefinitions()]
      const actorMessages = new Map<string, string>()
      const snapshotMessages = new Map<string, string>()
      const inspector = createInspector(
        {
          send: (event: StatelyInspectionEvent) => {
            const message = JSON.stringify(event)
            if (event.type === "@xstate.actor") actorMessages.set(event.sessionId, message)
            if (event.type === "@xstate.snapshot") snapshotMessages.set(event.sessionId, message)
            this.run?.relay?.publish(message)
          },
        },
        {
          sanitizeEvent: sanitizeInspectionEvent,
          sanitizeContext: sanitizeInspectionContext,
          serialize: inspectionEnvelope,
        },
      )
      const run: Run = {
        database,
        definitions,
        instances: new Map(),
        actorMessages,
        snapshotMessages,
        inspector,
      }
      this.run = run
      run.relay = startInspectionRelay({
        catalog: () => this.catalog(run),
        replay: () => [...run.actorMessages.values(), ...run.snapshotMessages.values()],
        onFirstViewer: () => this.attach(run),
        onLastViewer: () => this.detach(run),
      })
      this.current = {
        enabled: true,
        connection: "running",
        inspectorURL: run.relay.url,
        machineCount: definitions.length,
        error: null,
      }
      return this.status
    } catch (error) {
      if (this.run) this.stop()
      else database?.close()
      this.current = {
        ...disabled(),
        connection: "error",
        error: error instanceof Error ? error.message : String(error),
      }
      return this.status
    }
  }

  private catalog(run: Run): Catalog {
    if (!run.unsubscribe) this.refresh(run)
    return {
      definitions: run.definitions,
      instances: [...run.instances.values()],
      limitPerMachinePerProject: INSPECTION_INSTANCE_LIMIT,
    }
  }

  private attach(run: Run) {
    if (this.run !== run || run.unsubscribe) return
    run.cursor = inspectionEventWatermark(run.database)
    this.refresh(run)
    const sources = new Set([...inspectionTables, ...inspectionEventTables])
    run.unsubscribe = databaseChanges.subscribeTables(this.databasePath, (tables) => {
      if ([...tables].some((table) => sources.has(table))) this.schedule(run)
    })
    // The shared commit feed is primary; SQLite's data_version also notices writes from a
    // separate process/worker. This check runs only with an open developer viewer.
    run.fallback = setInterval(() => {
      const version = run.database
        .query<{ data_version: number }, []>("PRAGMA data_version")
        .get()?.data_version
      if (version !== run.dataVersion) this.schedule(run)
    }, 2_000)
  }

  private detach(run: Run) {
    run.unsubscribe?.()
    run.unsubscribe = undefined
    if (run.pending) clearTimeout(run.pending)
    run.pending = undefined
    if (run.fallback) clearInterval(run.fallback)
    run.fallback = undefined
    run.cursor = undefined
  }

  projectsChanged() {
    const run = this.run
    if (run?.unsubscribe) this.schedule(run)
  }

  private schedule(run: Run) {
    if (this.run !== run || run.pending) return
    run.pending = setTimeout(() => {
      run.pending = undefined
      if (this.run !== run || !run.unsubscribe) return
      try {
        this.refresh(run)
      } catch (error) {
        this.stop()
        this.current = {
          ...disabled(),
          connection: "error",
          error: error instanceof Error ? error.message : String(error),
        }
      }
    }, 250)
  }

  private refresh(run: Run) {
    const projects = [...this.projects.keys()]
    const { instances, batch, version } = run.database
      .transaction(() => ({
        instances: projects.flatMap((project) => readInspectionInstances(run.database, project)),
        batch: run.cursor ? readInspectionEvents(run.database, run.cursor, projects) : undefined,
        version: run.database.query<{ data_version: number }, []>("PRAGMA data_version").get()
          ?.data_version,
      }))
      .deferred()
    run.dataVersion = version
    if (batch) run.cursor = batch.cursor
    const next = new Map(instances.map((instance) => [instance.id, instance]))
    const definitions = new Map(
      run.definitions.map((definition) => [definition.id, definition.config]),
    )
    const snapshotOf = (instance: Instance) => {
      const config = definitions.get(instance.machineID)
      const states =
        config && typeof config === "object"
          ? (Reflect.get(config, "states") as Record<string, { type?: string }> | undefined)
          : undefined
      const status = states?.[instance.value]?.type === "final" ? "done" : "active"
      return { status, value: instance.value, context: instance.context ?? {} } as const
    }
    let changed = false
    for (const instance of next.values()) {
      if (run.instances.has(instance.id)) continue
      const config = definitions.get(instance.machineID)
      if (!config) continue
      const snapshot = snapshotOf(instance)
      run.inspector.actor(
        {
          sessionId: instance.id,
          logic: { config },
          send: () => undefined,
          getSnapshot: () => snapshot,
        } as Parameters<Run["inspector"]["actor"]>[0],
        snapshot,
      )
      run.inspector.snapshot(instance.id, snapshot)
      changed = true
    }
    const latestEdge = new Map<string, string>()
    for (const edge of batch?.events ?? []) {
      const instance = next.get(edge.id) ?? run.instances.get(edge.id)
      if (!instance || !run.actorMessages.has(edge.id)) continue
      const from =
        edge.context?.from ?? latestEdge.get(edge.id) ?? run.instances.get(edge.id)?.value
      run.relay?.publish(
        JSON.stringify({
          type: "lazers.transition",
          id: edge.id,
          from,
          to: edge.value,
          event: edge.event,
        }),
      )
      run.inspector.event(edge.id, { type: edge.event }, { source: "lazers-runtime" })
      const snapshot = snapshotOf({
        ...instance,
        value: edge.value,
        context: { ...instance.context, ...edge.context },
      } as Instance)
      run.inspector.snapshot(edge.id, snapshot, { event: { type: edge.event } })
      latestEdge.set(edge.id, edge.value)
    }
    for (const instance of next.values()) {
      const previous = run.instances.get(instance.id)
      if (latestEdge.get(instance.id) === instance.value && previous?.value !== instance.value) {
        changed = true
        continue
      }
      if (!previous && !latestEdge.has(instance.id)) continue
      if (
        previous &&
        JSON.stringify(previous) === JSON.stringify(instance) &&
        !latestEdge.has(instance.id)
      )
        continue
      run.inspector.snapshot(instance.id, snapshotOf(instance))
      changed = true
    }
    for (const id of run.instances.keys()) {
      if (next.has(id)) continue
      run.actorMessages.delete(id)
      run.snapshotMessages.delete(id)
      changed = true
    }
    run.instances = next
    if (changed) run.relay?.publish(JSON.stringify({ type: "lazers.catalog" }))
    if (batch?.more && run.unsubscribe) this.schedule(run)
  }

  stop(): InspectorStatus {
    this.generation++
    this.starting = undefined
    const run = this.run
    this.run = undefined
    if (run) {
      this.detach(run)
      run.relay?.close()
      run.database.close()
    }
    this.current = disabled()
    return this.status
  }
}

const serviceKey = Symbol.for("lazers.developer-inspector.v1")
const host = globalThis as typeof globalThis & { [serviceKey]?: Map<string, InspectionService> }
const services = (host[serviceKey] ??= new Map())

/** Core-owned handle for the service-wide toggle. Disposing one project leaves other cores live. */
export class XStateInspectorManager {
  private readonly service: InspectionService
  private readonly databasePath: string
  private disposed = false

  constructor(private readonly options: Options) {
    this.databasePath = realpathSync(options.databasePath)
    const existing = services.get(this.databasePath)
    if (existing && existing.codeGeneration !== options.generation) existing.dispose()
    const service =
      existing?.codeGeneration === options.generation && existing
        ? existing
        : new InspectionService(this.databasePath, options.generation)
    services.set(this.databasePath, service)
    this.service = service
    service.projects.set(
      options.projectDirectory,
      (service.projects.get(options.projectDirectory) ?? 0) + 1,
    )
    service.projectsChanged()
    service.observePreference(options.enabled === true)
  }

  status() {
    return this.service.status
  }
  start() {
    return this.service.start()
  }
  stop() {
    return this.service.stop()
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    const count = (this.service.projects.get(this.options.projectDirectory) ?? 1) - 1
    if (count > 0) this.service.projects.set(this.options.projectDirectory, count)
    else this.service.projects.delete(this.options.projectDirectory)
    if (this.service.projects.size) this.service.projectsChanged()
    else {
      this.service.dispose()
      if (services.get(this.databasePath) === this.service) services.delete(this.databasePath)
    }
  }
}
