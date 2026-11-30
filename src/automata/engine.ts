import type { AutomataConfig } from "./contract.ts"
import type { AutomataHost, AutomataObservation } from "./host.ts"
import {
  createRunDirectory,
  isDirectory,
  removeRunDirectory,
  runDirectory,
  unsavedFiles,
} from "./location.ts"
import { runPrompt } from "./prompt.ts"
import { modelOf, type AutomataRunRow, type AutomataStore } from "./store.ts"

/** Where one open run goes next, from what the host reports now. */
export type RunDecision =
  | { to: "running" | "waiting"; attention: string | null; wake?: true }
  | { to: "interrupted" }
  | { to: "succeeded" }
  | { to: "failed"; error?: string }

/**
 * A turn counts only once it went busy at or after the prompt, so an earlier turn's outcome never
 * settles this run. OpenCode records that a turn began before it takes the input, so a session with
 * neither has lost the message; one that still holds it, idle, is woken again (`wake`).
 */
export function decideRun(
  run: Pick<AutomataRunRow, "prompted_at">,
  seen: AutomataObservation,
): RunDecision {
  if (!seen.found) return { to: "failed", error: "Its session was deleted." }
  if (seen.permissions > 0) return { to: "waiting", attention: "Waiting for a permission" }
  if (seen.forms > 0) return { to: "waiting", attention: "Waiting for an answer" }
  if (seen.busy || seen.background > 0) return { to: "running", attention: null }
  const began = seen.busyAt !== undefined && seen.busyAt >= (run.prompted_at ?? 0)
  if (seen.pendingInput)
    return { to: "running", attention: null, ...(began ? {} : { wake: true as const }) }
  if (!began) return { to: "failed", error: "Its message was removed before it ran." }
  if (seen.outcome === undefined) return { to: "running", attention: null }
  if (seen.outcome === "interrupted") return { to: "interrupted" }
  return { to: seen.outcome }
}

const ENDED: readonly AutomataRunRow["state"][] = ["succeeded", "failed", "cancelled", "skipped"]

export type AutomataEngineDeps = {
  store: AutomataStore
  host: AutomataHost
  now: () => number
  projectDirectory: string
  /** Where on-demand folders live. */
  root: string
  title: (config: AutomataConfig) => string
  task: (id: string) => { id: string; reference: string } | undefined
  onError?: (error: unknown, context: string) => void
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

export class AutomataEngine {
  constructor(private readonly deps: AutomataEngineDeps) {}

  /** One pass: claim what is due, advance every open run, clean the folders of ended ones. */
  async tick(): Promise<void> {
    this.deps.store.claimDue(this.deps.now())
    for (const run of this.deps.store.openRuns())
      await this.advance(run).catch((error) => {
        // The host or disk could not answer: the run stays where it is and the next pass asks again.
        this.deps.store.note(run.id, { error: message(error) })
        this.deps.onError?.(error, run.id)
      })
    for (const location of this.deps.store.locationsToClean())
      await this.clean(location.run_id).catch((error) =>
        this.deps.onError?.(error, location.directory),
      )
  }

  private async advance(row: AutomataRunRow) {
    let run: AutomataRunRow | undefined = row
    if (run.state === "queued") run = this.deps.store.move(run.id, "queued", "launching")
    if (run?.state === "launching") run = await this.launch(run)
    if (run && ["running", "waiting", "interrupted"].includes(run.state)) await this.observe(run)
  }

  /** Every step is keyed by an id or path recorded before it, so a repeated launch changes nothing. */
  private async launch(run: AutomataRunRow): Promise<AutomataRunRow | undefined> {
    const { store, host, now, projectDirectory } = this.deps
    const config = store.config(run.automata_id, run.revision)
    const fail = (error: string) =>
      store.move(run.id, "launching", "failed", { error, ended_at: now() })
    const location = await this.place(run, config)
    if (!location) {
      const folder =
        config.location.kind === "directory" ? config.location.directory : projectDirectory
      return fail(
        `The folder ${folder} does not exist. Choose another location, then run it again.`,
      )
    }
    const model = modelOf(run.requested_model_json)
    try {
      await host.create({
        id: run.session_id,
        agent: run.agent,
        ...(model ? { model } : {}),
        directory: location,
        title: this.deps.title(config),
        metadata: { lazersAutomataRun: run.id, lazersAutomata: run.automata_id },
      })
    } catch (error) {
      // Absent after a failed create: it never started. Present: the response was lost.
      if (!(await host.observe(run.session_id)).found)
        return fail(`The session could not start: ${message(error)}`)
    }
    const text = this.prompt(run, config)
    const promptedAt = run.prompted_at ?? now()
    if (run.prompted_at === null)
      store.note(run.id, { prompted_at: promptedAt, directory: location })
    try {
      await host.prompt({
        sessionID: run.session_id,
        messageID: run.message_id,
        text,
        directory: location,
      })
    } catch (error) {
      const seen = await host.observe(run.session_id)
      const admitted =
        seen.found &&
        (seen.busy || seen.pendingInput || (seen.busyAt !== undefined && seen.busyAt >= promptedAt))
      if (!admitted) return fail(`The session could not be prompted: ${message(error)}`)
    }
    return store.move(run.id, "launching", "running", {
      prompted_at: promptedAt,
      directory: location,
      error: null,
    })
  }

  private prompt(run: AutomataRunRow, config: AutomataConfig) {
    const { store } = this.deps
    const prior = store.priorRuns(run)
    const task = config.taskID ? this.deps.task(config.taskID) : undefined
    return runPrompt({
      config,
      run,
      prior,
      priorLinks: prior.latest ? store.links(prior.latest.id) : [],
      artifacts: store.artifacts(run.automata_id),
      ...(task ? { task } : {}),
    })
  }

  /** The folder the run executes in, or undefined when the configured one is gone. */
  private async place(run: AutomataRunRow, config: AutomataConfig): Promise<string | undefined> {
    const { store, now, projectDirectory, root } = this.deps
    if (config.location.kind === "on-demand") {
      const directory =
        store.location(run.id)?.directory ?? runDirectory(root, run.automata_id, run.id)
      store.reserveLocation(run.id, directory, now())
      await createRunDirectory(directory)
      store.moveLocation(run.id, "creating", "active")
      return directory
    }
    const directory =
      config.location.kind === "directory" ? config.location.directory : projectDirectory
    return (await isDirectory(directory)) ? directory : undefined
  }

  private async observe(run: AutomataRunRow) {
    const { store, host, projectDirectory } = this.deps
    const seen = await host.observe(run.session_id)
    const decision = decideRun(run, seen)
    if (seen.found && seen.busyAt !== undefined && seen.busyAt >= (run.prompted_at ?? 0))
      if (run.started_at === null) store.note(run.id, { started_at: seen.busyAt })
    const from = run.state
    switch (decision.to) {
      case "running":
      case "waiting":
        if (decision.to !== from)
          store.move(run.id, from, decision.to, { attention: decision.attention, error: null })
        else store.note(run.id, { attention: decision.attention, error: null })
        if (decision.wake)
          // The same message id is the same input: this only wakes the session that holds it.
          await host.prompt({
            sessionID: run.session_id,
            messageID: run.message_id,
            text: this.prompt(run, store.config(run.automata_id, run.revision)),
            directory: run.directory ?? projectDirectory,
          })
        return
      case "interrupted":
        if (from !== "interrupted")
          store.move(run.id, from, "interrupted", {
            attention: null,
            error: "The turn was interrupted before it finished.",
          })
        return
      default:
        await this.settle(run, decision)
    }
  }

  private async settle(
    run: AutomataRunRow,
    decision: { to: "succeeded" | "failed"; error?: string },
  ) {
    const { store, host, now } = this.deps
    const reply = decision.error === undefined ? await host.reply(run.session_id) : undefined
    const facts = {
      attention: null,
      ended_at: now(),
      ...(reply?.model ? { model_json: JSON.stringify(reply.model) } : {}),
      ...(reply
        ? {
            result: reply.text || null,
            tokens_in: reply.inputTokens,
            tokens_out: reply.outputTokens,
            tokens_cache_read: reply.cacheReadTokens,
          }
        : {}),
    }
    if (decision.to === "succeeded" && !reply?.text)
      store.move(run.id, run.state, "failed", {
        ...facts,
        error: "It ended without a report. Open its session to see what it did.",
      })
    else if (decision.to === "succeeded")
      store.move(run.id, run.state, "succeeded", { ...facts, error: null })
    else
      store.move(run.id, run.state, "failed", {
        ...facts,
        error:
          decision.error ??
          (await host.failure(run.session_id)) ??
          "The model's turn failed. Open its session to see where.",
      })
    if (store.location(run.id)) await this.clean(run.id)
  }

  /** Stop a run a person no longer wants. Its session and links stay. */
  async stop(runID: string): Promise<boolean> {
    const { store, host, now } = this.deps
    const run = store.run(runID)
    if (!run) return false
    if (run.state === "running" || run.state === "waiting" || run.state === "launching")
      if ((await host.observe(run.session_id)).found) await host.interrupt(run.session_id)
    const current = store.run(runID)!
    if (ENDED.includes(current.state)) return false
    const moved = store.move(runID, current.state, "cancelled", {
      ended_at: now(),
      attention: null,
      error: null,
    })
    return moved !== undefined
  }

  /**
   * Remove the folder of an ended run once its session is idle and every file in it is kept as an
   * artifact; otherwise keep it with the reason. The session moves to the project first removed
   * from disk, so it stays openable. Every step can be repeated.
   */
  async clean(runID: string, discard = false): Promise<"removed" | "retained" | "busy"> {
    const { store, host, now, projectDirectory, root } = this.deps
    const location = store.location(runID)
    const run = store.run(runID)
    if (!location || !run || location.state === "removed") return "removed"
    if (!ENDED.includes(run.state)) return "busy"
    const seen = await host.observe(run.session_id)
    if (seen.found && (seen.busy || seen.pendingInput || seen.background > 0)) return "busy"
    if (!discard) {
      const unsaved = await unsavedFiles(location.directory, (hash) =>
        store.holdsContent(run.automata_id, hash),
      )
      if (unsaved.length) {
        if (location.state === "creating") store.moveLocation(runID, "creating", "active")
        store.moveLocation(runID, "active", "retained", {
          reason: `Not saved as artifacts: ${unsaved.join(", ")}`,
        })
        return "retained"
      }
    }
    await host.retire(location.directory)
    await removeRunDirectory(root, location.directory)
    if (seen.found) await host.move(run.session_id, projectDirectory)
    store.moveLocation(runID, location.state, "removed", { reason: null, removed_at: now() })
    return "removed"
  }
}
