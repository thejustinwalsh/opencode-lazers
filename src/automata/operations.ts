import { isDirectory } from "./location.ts"
import { resolveOperatorScope } from "../projects/operator-access.ts"
import { canonicalPath } from "../projects/scope.ts"
import { TaskRepository } from "../storage.ts"
import type { AutomataCaller } from "./contract.ts"
import { materializeArtifact } from "./materialize.ts"
import { AutomataConfig, type AutomataRefusal } from "./contract.ts"
import type { AutomataEngine } from "./engine.ts"
import {
  AutomataArchivedError,
  AutomataConflictError,
  AutomataMissingError,
  type AutomataStore,
} from "./store.ts"

const refuse = (refusal: AutomataRefusal["refusal"], message: string): AutomataRefusal => ({
  ok: false,
  refusal,
  message,
})

const refused = (error: unknown): AutomataRefusal => {
  if (error instanceof AutomataConflictError)
    return refuse(
      "CONFLICT",
      "This Automata was changed elsewhere. Reload it, then apply your edit again.",
    )
  if (error instanceof AutomataArchivedError) return refuse("INVALID", error.message)
  if (error instanceof AutomataMissingError) return refuse("NOT_FOUND", error.message)
  return refuse("HOST", error instanceof Error ? error.message : String(error))
}

/** The commands behind `lz.automata`; separate from registration so tests call them directly. */
export function automataOperations(deps: {
  store: AutomataStore
  engine: Pick<AutomataEngine, "stop" | "discard">
  projectID: string
  databasePath: string
  wake: () => void
  now?: () => number
}) {
  const { store, engine } = deps
  const now = deps.now ?? Date.now
  return {
    authorizeOperator(
      target: Extract<AutomataCaller, { operator: unknown }>["operator"],
      receivingDirectory: string,
    ) {
      const directory = store.projectDirectory
      const repository = new TaskRepository(deps.databasePath, directory)
      try {
        const checkout = resolveOperatorScope(repository, target).coverage.projects[0]?.checkouts[0]
        if (
          !checkout?.loaded ||
          checkout.canonicalDirectory !== canonicalPath(directory) ||
          checkout.canonicalDirectory !== canonicalPath(receivingDirectory)
        )
          throw new Error("That Automata project checkout is not served by this location.")
      } finally {
        repository.close()
      }
    },
    async materialize(input: { artifactID: string; revision: number }) {
      try {
        if (
          !store.artifactByID(input.artifactID) ||
          !store.hasRevision(input.artifactID, input.revision)
        )
          return refuse("NOT_FOUND", "That artifact revision is gone.")
        return {
          ok: true as const,
          path: await materializeArtifact(
            store,
            deps.databasePath,
            input.artifactID,
            input.revision,
          ),
        }
      } catch (error) {
        return refused(error)
      }
    },
    async save(input: { id: string; expectedRevision: number; config: unknown }) {
      if (store.nativeSchedule(input.id)?.native_id)
        return refuse("INVALID", "Manage this schedule in OpenCode Automations.")
      const parsed = AutomataConfig.safeParse(input.config)
      if (!parsed.success) {
        const [issue] = parsed.error.issues
        return refuse(
          "INVALID",
          issue ? `${issue.path.join(".") || "Automata"}: ${issue.message}` : "Invalid Automata",
        )
      }
      const { location } = parsed.data
      try {
        if (location.kind === "directory" && !(await isDirectory(location.directory)))
          return refuse("INVALID", `The folder ${location.directory} does not exist.`)
        const saved = store.save({
          ...input,
          config: parsed.data,
          projectID: deps.projectID,
          now: now(),
        })
        deps.wake()
        return { ok: true as const, ...saved }
      } catch (error) {
        return refused(error)
      }
    },
    setState(input: { id: string; state: "active" | "paused" | "archived" }) {
      if (store.nativeSchedule(input.id)?.native_id)
        return refuse("INVALID", "Pause, resume or delete this schedule in OpenCode Automations.")
      try {
        store.setState(input.id, input.state, now())
        deps.wake()
        return { ok: true as const }
      } catch (error) {
        return refused(error)
      }
    },
    run(input: { id: string; requestID: string; input?: string; retryOf?: string }) {
      try {
        const claimed = store.claimManual({ ...input, now: now() })
        if ("busy" in claimed)
          return refuse("BUSY", "It is already running. Stop that run or wait for it to finish.")
        deps.wake()
        return { ok: true as const, runID: claimed.run.id }
      } catch (error) {
        return refused(error)
      }
    },
    async stop(runID: string) {
      const run = store.run(runID)
      if (!run || !store.get(run.automata_id)) return refuse("NOT_FOUND", "That run is gone.")
      try {
        await engine.stop(runID)
        deps.wake()
        return { ok: true as const }
      } catch (error) {
        return refused(error)
      }
    },
    async discardLocation(runID: string) {
      const run = store.run(runID)
      if (!run || !store.get(run.automata_id)) return refuse("NOT_FOUND", "That run is gone.")
      try {
        return (await engine.discard(runID))
          ? { ok: true as const }
          : refuse("BUSY", "The run is still working in that folder. Stop it first.")
      } catch (error) {
        return refused(error)
      }
    },
  }
}
export type AutomataOperations = ReturnType<typeof automataOperations>
