import { Effect } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { joinNativeEvents } from "../core/event-hub.ts"
import type { HostMessageClient } from "../core/host-messages.ts"
import { projectForDirectory } from "../projects/registry.ts"
import {
  PROJECT_RECONCILIATION_INTERVAL_MS,
  sharedScheduler,
} from "../runner/scheduler-coordinator.ts"
import { sessionTitle } from "../runner/session-title.ts"
import type { RunnerStore } from "../runner/store.ts"
import type { TaskRepository } from "../storage.ts"
import { AutomataEngine } from "./engine.ts"
import { admitAutomataCallers } from "./callers.ts"
import { automataHost } from "./host.ts"
import { delegatedSessions } from "./ownership.ts"
import { automataRoot } from "./location.ts"
import { automataOperations, type AutomataOperations } from "./operations.ts"
import { installAutomataSchema } from "./schema.ts"
import { AutomataStore } from "./store.ts"
import { migrateNativeSchedules } from "./native-schedule.ts"
import { automataWake, bootLocation } from "./wake.ts"

/** Host events that can move a run of one of this project's Automata. */
export const EVENTS = [
  "session.inbox.enqueued",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.deleted",
  "permission.asked",
  "permission.replied",
  "form.created",
  "form.replied",
  "form.cancelled",
  "experimental.job.updated",
] as const

export type AutomataCore = {
  readonly store: AutomataStore
  readonly engine: AutomataEngine
  readonly operations: AutomataOperations
  /** Claim and advance on the next scheduler turn. */
  wake(): void
}

const sessionOf = (event: unknown): string | undefined => {
  const data = (event as { data?: { sessionID?: unknown; info?: { sessionID?: unknown } } } | null)
    ?.data
  const id = data?.sessionID ?? data?.info?.sessionID
  return typeof id === "string" ? id : undefined
}

/**
 * The project's Automata on its core: one participant of the process scheduler, fenced by the
 * project's runner lease so one process drives a project. It wakes at the next due time, on host
 * events of open runs, and on the scheduler's reconciliation interval.
 */
export function startAutomata(input: {
  repository: TaskRepository
  runnerStore: RunnerStore
  /** The runtime's lease owner: the core holds one lease for all its work. */
  owner: string
  ctx: Pick<Plugin.Context, "session" | "event">
  host: Parameters<typeof automataHost>[1] & { messages: HostMessageClient }
  projectID: string
  directory: string
  generation: string
}): AutomataCore & { dispose(): Promise<void> } {
  const { repository, runnerStore, projectID } = input
  installAutomataSchema(repository)
  const store = new AutomataStore(repository)
  const warn = (message: string) => (error: unknown, context: string) =>
    void Effect.runPromise(Effect.logWarning(message, { context, error: String(error) }))
  const host = automataHost(
    input.ctx,
    input.host,
    input.host.messages,
    delegatedSessions(repository),
  )
  const engine = new AutomataEngine({
    store,
    host,
    now: Date.now,
    projectDirectory: repository.projectDirectory,
    root: automataRoot(repository.path),
    title: (config) =>
      sessionTitle(
        projectForDirectory(repository, repository.projectDirectory)?.code ?? "LZ",
        config.name,
      ),
    task: (id) => {
      const reference = repository.read((db) =>
        db
          .query<{ reference: string }, [string, string]>(
            "SELECT reference FROM task_references WHERE project_directory=? AND task_id=?",
          )
          .get(repository.projectDirectory, id),
      )?.reference
      return reference ? { id, reference } : undefined
    },
    onError: warn("LAZERS Automata run could not advance"),
  })
  const processWake = automataWake(repository.path, input.generation, {
    boot: bootLocation,
    onError: warn("LAZERS could not wake a project for its Automata"),
  })
  const leaveCallers = admitAutomataCallers(projectID, (ids) => store.ownsSession(ids))
  let watched = new Set<string>()
  const registration = sharedScheduler.register(
    JSON.stringify(["automata", repository.path, repository.projectDirectory, projectID]),
    {
      intervalMs: PROJECT_RECONCILIATION_INTERVAL_MS,
      run: async () => {
        if (runnerStore.claim(input.owner) === null) {
          registration.request(runnerStore.leaseRetryDelayMs())
          return
        }
        await engine.tick()
        await migrateNativeSchedules(store, host).catch((error) =>
          warn("LAZERS could not migrate Automata schedules")(error, repository.projectDirectory),
        )
        watched = new Set(engine.watched())
        const due = store.nextDueAt()
        const wait = due === undefined ? Infinity : due - Date.now()
        // Still due after a pass means a dispatch pause holds it; unpausing wakes this participant.
        if (wait > 0 && wait < PROJECT_RECONCILIATION_INTERVAL_MS) registration.request(wait)
      },
      onError: (error) => warn("LAZERS Automata pass failed")(error, repository.projectDirectory),
    },
  )
  const leave = joinNativeEvents(
    input.ctx,
    EVENTS,
    {
      attached: () => registration.request(),
      event: (event) => {
        if (watched.size === 0) return
        const sessionID = sessionOf(event)
        if (sessionID === undefined || watched.has(sessionID)) registration.request()
      },
      gap: () => registration.request(),
    },
    input.directory,
  )
  registration.request()
  processWake.changed()
  const wake = () => {
    registration.request()
    processWake.changed()
  }
  return {
    store,
    engine,
    operations: automataOperations({
      store,
      engine,
      projectID,
      wake,
      databasePath: repository.path,
    }),
    wake,
    async dispose() {
      leave()
      leaveCallers()
      await registration.dispose()
      // The process wake stays: it is what loads this project again when an Automata is due.
      processWake.changed()
    },
  }
}
