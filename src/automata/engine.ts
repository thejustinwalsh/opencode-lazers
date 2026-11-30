import type { AutomataConfig } from "./contract.ts"
import {
  isAfterStop,
  type AutomataHost,
  type AutomataObservation,
  type OwnedJob,
  type PendingInput,
} from "./host.ts"
import {
  createRunDirectory,
  isDirectory,
  removeRunDirectory,
  runDirectory,
  unsavedFiles,
} from "./location.ts"
import { runPrompt } from "./prompt.ts"
import { modelOf, stopPoint, type AutomataRunRow, type AutomataStore } from "./store.ts"

/** Where one open run goes next, from what the host reports now. */
export type RunDecision =
  | { to: "running" | "waiting"; attention: string | null; wake?: true }
  | { to: "interrupted" }
  | { to: "succeeded" }
  | { to: "failed"; error?: string }

/**
 * A turn counts only once it went busy at or after the prompt, so an earlier turn's outcome never
 * settles this run. Work the run delegated holds it until OpenCode delivered its result and the turn
 * that took it ended. A session that holds the run's message or such a result, idle, is woken.
 */
export function decideRun(
  run: Pick<AutomataRunRow, "prompted_at" | "message_id">,
  seen: AutomataObservation,
): RunDecision {
  if (!seen.found) return { to: "failed", error: "Its session was deleted." }
  if (seen.permissions > 0) return { to: "waiting", attention: "Waiting for a permission" }
  if (seen.forms > 0) return { to: "waiting", attention: "Waiting for an answer" }
  if (seen.busy) return { to: "running", attention: null }
  const [job] = seen.jobs
  if (job) return { to: "running", attention: jobText(job) }
  if (seen.children.length) return { to: "running", attention: "Its subagents are working" }
  const began = seen.busyAt !== undefined && seen.busyAt >= (run.prompted_at ?? 0)
  if (!began)
    return seen.pending.some((input) => input.id === run.message_id)
      ? { to: "running", attention: null, wake: true }
      : { to: "failed", error: "Its message was removed before it ran." }
  if (seen.outcome === undefined) return { to: "running", attention: null }
  // A person stopped the turn, or a restart did and OpenCode may resume it: neither is woken here.
  if (seen.outcome === "interrupted") return { to: "interrupted" }
  if (seen.pending.some((input) => input.kind === "notice"))
    return { to: "running", attention: null, wake: true }
  return { to: seen.outcome }
}

function jobText(job: OwnedJob): string {
  if (!job.running) return "A result is being delivered to it"
  return job.kind === "subagent"
    ? `A subagent is working: ${job.title}`
    : `Work it started is running: ${job.title}`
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

/** Where a run's session is placed, and the folder of its own it works in when that is another. */
type Placement = { directory: string; scratch?: string }

export class AutomataEngine {
  /** Runs whose launch is between its host calls here; a stop leaves finishing to that launch. */
  private readonly launching = new Set<string>()
  /** The sessions of each open run's family, as last observed: their events concern the run. */
  private readonly families = new Map<string, readonly string[]>()

  constructor(private readonly deps: AutomataEngineDeps) {}

  /** One pass: claim what is due, advance every open run, clean the folders of ended ones. */
  async tick(): Promise<void> {
    const { store } = this.deps
    store.claimDue(this.deps.now())
    for (const run of store.openRuns())
      await this.advance(run).catch((error) => {
        // The host or disk could not answer: the run stays where it is and the next pass asks again.
        store.note(run.id, { error: message(error) })
        this.deps.onError?.(error, run.id)
      })
    await store.dropAbandonedUploads()
    for (const location of store.locationsToClean()) await this.cleanNoted(location.run_id)
  }

  /** Sessions whose host events can move a run or let a folder go. */
  watched(): string[] {
    const { store } = this.deps
    const open = store.openRuns()
    for (const id of this.families.keys())
      if (!open.some((run) => run.id === id)) this.families.delete(id)
    return [
      ...open.flatMap((run) => [run.session_id, ...(this.families.get(run.id) ?? [])]),
      ...store.locationsToClean().map((location) => location.session_id),
    ]
  }

  private async advance(row: AutomataRunRow) {
    const { store, now } = this.deps
    // An earlier run of this pass may have changed it.
    let run = store.run(row.id)
    if (run?.state === "queued") {
      const continued = await this.settleInterrupted(run)
      run =
        (continued
          ? store.move(run.id, "queued", "skipped", {
              blocked_by: continued,
              ended_at: now(),
              error: "The interrupted run was continued.",
            })
          : store.move(run.id, "queued", "launching")) ?? store.run(row.id)
    }
    if (run?.state === "launching") run = await this.launch(run)
    if (run?.state === "stopping") await this.finishStop(run)
    else if (run && ["running", "waiting", "interrupted"].includes(run.state))
      await this.observe(run)
  }

  /**
   * Before a run starts, read its interrupted predecessors as they are now: one a person or a
   * restarted server continued is live again and keeps the place; the others end. Returns the live
   * one. A predecessor the host cannot answer for leaves the run queued for the next pass.
   */
  private async settleInterrupted(run: AutomataRunRow): Promise<string | undefined> {
    const { store, now } = this.deps
    for (const earlier of store.interruptedBefore(run)) {
      await this.observe(earlier)
      store.move(earlier.id, "interrupted", "failed", {
        ended_at: now(),
        error: "Interrupted; a later run took over.",
      })
    }
    return store.liveBefore(run)?.id
  }

  /**
   * The launch, then whatever a person decided meanwhile: each host call is awaited, and a stop can
   * land inside any of them. A prompt already on its way when the stop landed is interrupted here.
   */
  private async launch(run: AutomataRunRow): Promise<AutomataRunRow | undefined> {
    if (this.launching.has(run.id)) return undefined
    this.launching.add(run.id)
    let launched: AutomataRunRow | undefined
    try {
      launched = await this.start(run)
    } finally {
      this.launching.delete(run.id)
    }
    const current = this.deps.store.run(run.id)
    if (current?.state === "stopping" || current?.state === "cancelled")
      await this.finishStop(current)
    return launched
  }

  private stillLaunching(id: string) {
    return this.deps.store.run(id)?.state === "launching"
  }

  /** Every step is keyed by an id or path recorded before it, so a repeated launch changes nothing. */
  private async start(run: AutomataRunRow): Promise<AutomataRunRow | undefined> {
    const { store, host, now, projectDirectory } = this.deps
    const config = store.config(run.automata_id, run.revision)
    const fail = (error: string) =>
      store.move(run.id, "launching", "failed", { error, ended_at: now() })
    const placed = await this.place(run, config)
    if (!placed) {
      const folder =
        config.location.kind === "directory" ? config.location.directory : projectDirectory
      return fail(
        `The folder ${folder} does not exist. Choose another location, then run it again.`,
      )
    }
    if (!this.stillLaunching(run.id)) return undefined
    const model = modelOf(run.requested_model_json)
    try {
      await host.create({
        id: run.session_id,
        agent: run.agent,
        ...(model ? { model } : {}),
        directory: placed.directory,
        title: this.deps.title(config),
        metadata: {
          lazersAutomataRun: run.id,
          lazersAutomata: run.automata_id,
          lazersAutomataProject: projectDirectory,
        },
      })
    } catch (error) {
      // Absent after a failed create: it never started. Present: the response was lost.
      if (!(await host.observe(run.session_id)).found)
        return fail(`The session could not start: ${message(error)}`)
    }
    if (!this.stillLaunching(run.id)) return undefined
    const text = this.prompt(run, config, placed.scratch)
    const promptedAt = run.prompted_at ?? now()
    if (run.prompted_at === null)
      store.note(run.id, { prompted_at: promptedAt, directory: placed.directory })
    try {
      await host.prompt({
        sessionID: run.session_id,
        messageID: run.message_id,
        text,
        directory: placed.directory,
      })
    } catch (error) {
      const seen = await host.observe(run.session_id)
      const admitted =
        seen.found &&
        (seen.busy ||
          seen.pending.some((input) => input.id === run.message_id) ||
          (seen.busyAt !== undefined && seen.busyAt >= promptedAt))
      if (!admitted) return fail(`The session could not be prompted: ${message(error)}`)
    }
    return store.move(run.id, "launching", "running", {
      prompted_at: promptedAt,
      directory: placed.directory,
      error: null,
    })
  }

  /** Run the input the session holds: OpenCode answers the same message id with the input it has. */
  private async wake(run: AutomataRunRow) {
    const { store, host, projectDirectory } = this.deps
    const directory = run.directory ?? projectDirectory
    const scratch = store.location(run.id)?.directory
    await host.prompt({
      sessionID: run.session_id,
      messageID: run.message_id,
      text: this.prompt(
        run,
        store.config(run.automata_id, run.revision),
        scratch === directory ? undefined : scratch,
      ),
      directory,
    })
  }

  private prompt(run: AutomataRunRow, config: AutomataConfig, scratch?: string) {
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
      ...(scratch ? { scratch } : {}),
    })
  }

  /**
   * Where the run executes, or undefined when the configured folder is gone. An Architect plans and
   * tasks in the Automata's project, so its own folder is scratch space beside that checkout; an
   * artifact run works in its folder.
   */
  private async place(run: AutomataRunRow, config: AutomataConfig): Promise<Placement | undefined> {
    const { store, now, projectDirectory, root } = this.deps
    if (config.location.kind === "on-demand") {
      const folder =
        store.location(run.id)?.directory ?? runDirectory(root, run.automata_id, run.id)
      if (config.kind === "architect" && !(await isDirectory(projectDirectory))) return undefined
      store.reserveLocation(run.id, folder, now())
      await createRunDirectory(folder)
      store.moveLocation(run.id, "creating", "active")
      return config.kind === "architect"
        ? { directory: projectDirectory, scratch: folder }
        : { directory: folder }
    }
    const directory =
      config.location.kind === "directory" ? config.location.directory : projectDirectory
    return (await isDirectory(directory)) ? { directory } : undefined
  }

  private async look(run: AutomataRunRow) {
    const seen = await this.deps.host.observe(run.session_id)
    if (seen.found) this.families.set(run.id, seen.family)
    return seen
  }

  private async observe(run: AutomataRunRow) {
    const { store } = this.deps
    const seen = await this.look(run)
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
        if (decision.wake && store.run(run.id)?.state === "running") {
          await this.wake(run)
          const current = store.run(run.id)
          if (current?.state === "stopping" || current?.state === "cancelled")
            await this.finishStop(current)
        }
        return
      case "interrupted":
        if (from !== "interrupted")
          store.move(run.id, from, "interrupted", {
            ...(await this.facts(run)),
            attention: null,
            error: "The turn was interrupted before it finished.",
          })
        return
      default:
        await this.settle(run, decision)
    }
  }

  /** The model, effort and usage the run's turn recorded, and its closing text. */
  private async facts(run: AutomataRunRow, result = false) {
    const reply = await this.deps.host.reply(run.session_id)
    if (!reply) return {}
    return {
      ...(reply.model ? { model_json: JSON.stringify(reply.model) } : {}),
      ...(result ? { result: reply.text || null } : {}),
      tokens_in: reply.inputTokens,
      tokens_out: reply.outputTokens,
      tokens_cache_read: reply.cacheReadTokens,
    }
  }

  private async settle(
    run: AutomataRunRow,
    decision: { to: "succeeded" | "failed"; error?: string },
  ) {
    const { store, host, now } = this.deps
    const facts = {
      ...(decision.error === undefined ? await this.facts(run, true) : {}),
      attention: null,
      ended_at: now(),
    }
    if (decision.to === "succeeded")
      store.move(run.id, run.state, "succeeded", { ...facts, error: null })
    else
      store.move(run.id, run.state, "failed", {
        ...facts,
        error:
          decision.error ??
          (await host.failure(run.session_id)) ??
          "The model's turn failed. Open its session to see where.",
      })
    if (store.location(run.id)) await this.cleanNoted(run.id)
  }

  /**
   * Stop a run a person no longer wants. The decision is stored first, so it survives a host that
   * cannot answer, a restart and a launch in flight; the session is then interrupted. Its session
   * and links stay.
   */
  async stop(runID: string): Promise<boolean> {
    const { store, host } = this.deps
    for (;;) {
      const run = store.run(runID)
      if (!run || ENDED.includes(run.state)) return false
      // Which input came before the stop; a host that cannot say does not hold the decision up.
      const before =
        run.state === "stopping" || run.prompted_at === null || this.launching.has(runID)
          ? []
          : await host.inputs(run.session_id, run.message_id).catch(() => undefined)
      const family =
        run.state === "stopping"
          ? undefined
          : await host
              .observe(run.session_id)
              .then(async (seen) =>
                Promise.all(
                  (seen.found ? seen.family : [run.session_id]).map(async (id) => ({
                    id,
                    inputs: await host.stopInputs(id).catch(() => undefined),
                  })),
                ),
              )
              .catch(() => undefined)
      const stopping =
        run.state === "stopping"
          ? run
          : store.move(runID, run.state, "stopping", {
              attention: null,
              stopped_at: this.deps.now(),
              stopped_inputs: before
                ? JSON.stringify([
                    ...new Set([
                      ...before,
                      ...(family?.find((session) => session.id === run.session_id)?.inputs ?? []),
                    ]),
                  ])
                : null,
              stopped_sessions: family ? JSON.stringify(family) : null,
            })
      // The run moved between the read and the write: decide again on its new state.
      if (!stopping) continue
      if (this.launching.has(runID)) return true
      await this.finishStop(stopping).catch((error) => {
        // Still stopping: the next pass interrupts it again.
        store.note(runID, { error: message(error) })
        this.deps.onError?.(error, runID)
      })
      return true
    }
  }

  /**
   * One step of stopping the run's own work, and whether the host reports any of it left. What came
   * after the stop is not the run's: a person's message, an outcome LAZERS delivers, and whatever
   * the session does with them. The run's own is its message while untaken, its turn, the native
   * jobs and sessions it started, and their results.
   *
   * OpenCode resumes a turn a restart cut off from the claim it still holds, and an interrupt of an
   * idle session releases none. Waking the session with nothing to take does: it runs no model step
   * and commits the end of the execution (`release`). Until then the stop stays open.
   */
  private async halt(
    run: AutomataRunRow,
    withdrawn: ReadonlySet<string> = new Set(),
  ): Promise<boolean> {
    const { host } = this.deps
    const stop = stopPoint(run)
    const seen = await this.look(run)
    if (!seen.found) return true
    const later = await host.continuedAt(run.session_id, stop)
    const mine = (startedAt: number) => later === undefined || startedAt < later
    const scope = async (observation: Extract<AutomataObservation, { found: true }>) => {
      const ids = new Set([
        ...observation.children.map((child) => child.id),
        ...observation.jobs.flatMap((job) =>
          [job.childID, job.ownerID].filter((id): id is string => !!id && id !== run.session_id),
        ),
        ...observation.pending.flatMap((input) => (input.childID ? [input.childID] : [])),
      ])
      const owned = new Set(
        (
          await Promise.all(
            [...ids].map(async (id) =>
              (await host.ownsStoppedSession(run.session_id, id, stop)) ? id : undefined,
            ),
          )
        ).filter((id): id is string => id !== undefined),
      )
      const own = (input: PendingInput) =>
        input.id === run.message_id ||
        (input.kind === "notice" && (!input.childID || owned.has(input.childID)))
      return {
        own,
        children: observation.children.filter((child) => owned.has(child.id)),
        jobs: observation.jobs.filter(
          (job) =>
            (!job.childID || owned.has(job.childID)) &&
            (!job.ownerID || job.ownerID === run.session_id || owned.has(job.ownerID)) &&
            (job.childID !== undefined ||
              (job.ownerID !== undefined && job.ownerID !== run.session_id) ||
              mine(job.startedAt)),
        ),
      }
    }
    const { own, jobs, children } = await scope(seen)
    for (const input of seen.pending.filter(own)) {
      // Taken meanwhile, or refused: what the host reports next says which.
      await host.cancelInput(run.session_id, input.id).catch(async (error: unknown) => {
        const now = await host.observe(run.session_id)
        if (now.found && now.pending.some((held) => held.id === input.id)) throw error
      })
    }
    const turn = seen.busy && later === undefined
    for (const job of jobs) if (job.running) await host.cancelJob(job.id)
    for (const child of children)
      if (child.executing) await host.interrupt(child.id)
      else await this.release(child.id, child.directory)
    if (turn) await host.interrupt(run.session_id)
    if (seen.cutOff && later === undefined && !seen.pending.some((input) => input.kind === "move"))
      // Repeating input the session already took only wakes it, and nothing below it.
      if (await host.took(run.session_id, run.message_id)) await this.wake(run)
      else if (seen.children.some((child) => !children.some((owned) => owned.id === child.id)))
        return false
      else await this.release(run.session_id, seen.directory)
    const left = await this.look(run)
    if (!left.found) return true
    const leftScope = await scope(left)
    // An interrupted turn can leave the message it had not taken, or a result, behind.
    const before = new Set([...withdrawn, ...seen.pending.map((input) => input.id)])
    if (left.pending.some((input) => leftScope.own(input) && !before.has(input.id)))
      return this.halt(run, before)
    const clear =
      !left.pending.some(leftScope.own) &&
      !(left.busy && later === undefined) &&
      !(left.cutOff && later === undefined) &&
      leftScope.jobs.length === 0 &&
      leftScope.children.length === 0
    // The interrupt left input that came after the stop held. It runs once the run's turn is gone.
    if (
      !left.busy &&
      !left.pending.some(leftScope.own) &&
      left.pending.some(
        (input) =>
          (input.kind === "input" || input.childID !== undefined) &&
          !leftScope.own(input) &&
          isAfterStop(stop, input.id, input.createdAt),
      )
    )
      if (await host.took(run.session_id, run.message_id)) await this.wake(run)
      else await host.interrupt(run.session_id, true)
    return clear
  }

  /**
   * End a cut-off turn's claim by a move in place, or home when the folder is gone. OpenCode moves
   * the session's own children in that folder with it, so this is for a session that has none of
   * another authority's: a subagent, or a run whose message was never taken.
   */
  private async release(sessionID: string, directory: string) {
    const { host, projectDirectory } = this.deps
    await host.move(sessionID, (await isDirectory(directory)) ? directory : projectDirectory)
  }

  /** A stopped run is cancelled once the host reports none of its work left; until then it is asked again. */
  private async finishStop(run: AutomataRunRow) {
    const { store, now } = this.deps
    if (!(await this.halt(run)) || run.state !== "stopping") return
    store.move(run.id, "stopping", "cancelled", {
      ...(await this.facts(run)),
      attention: null,
      ended_at: now(),
      error: null,
    })
  }

  /** A person's request to delete a run's folder with whatever it holds, kept until it is done. */
  async discard(runID: string): Promise<boolean> {
    const { store } = this.deps
    for (;;) {
      const location = store.location(runID)
      const run = store.run(runID)
      if (!location || !run || !ENDED.includes(run.state)) return false
      if (location.state === "removed") return true
      if (
        location.state !== "discarding" &&
        !store.moveLocation(runID, location.state, "discarding")
      )
        continue
      await this.cleanNoted(runID)
      return true
    }
  }

  private async cleanNoted(runID: string) {
    await this.clean(runID).catch((error) => {
      this.deps.store.noteLocation(runID, `Cleanup failed and is tried again: ${message(error)}`)
      this.deps.onError?.(error, runID)
    })
  }

  /**
   * Remove the folder of an ended run once the plans and tasks it produced are finished, the
   * sessions in it are idle and every file in it is kept as an artifact (or the person discarded
   * them); otherwise say why it is still there. Sessions move to the project first, and the folder
   * goes only once the host reports none left in it and its location retired, so a kept session
   * never points at a folder that is gone. Each pass reads every fact again.
   */
  async clean(runID: string): Promise<"removed" | "retained" | "waiting"> {
    const { store, host, now, projectDirectory, root } = this.deps
    const location = store.location(runID)
    const run = store.run(runID)
    if (!location || !run || location.state === "removed") return "removed"
    if (!ENDED.includes(run.state)) return "waiting"
    const wait = (reason: string) => {
      store.noteLocation(runID, reason)
      return "waiting" as const
    }
    const open = store.openObligations(runID)
    if (open)
      return wait(
        open === 1
          ? "Kept until the plan or task this run produced is finished."
          : `Kept until the ${open} plans and tasks this run produced are finished.`,
      )
    // The files that keep the folder; none once the person discarded them.
    const unsaved = async () =>
      location.state === "discarding"
        ? []
        : unsavedFiles(location.directory, (hash) => store.holdsContent(run.automata_id, hash))
    const retain = (files: string[]) => {
      store.retainLocation(runID, files)
      return "retained" as const
    }
    const placed = await host.sessionsWithin(location.directory, run.created_at)
    for (const sessionID of placed) {
      const seen = await host.observe(sessionID)
      if (!seen.found) continue
      if (seen.busy || seen.children.length || seen.jobs.length)
        return wait("A session in the folder is still working.")
      if (seen.pending.length) return wait("A session in the folder has a message waiting.")
    }
    const files = await unsaved()
    if (files.length) return retain(files)
    if (placed.length) {
      for (const sessionID of placed) await host.move(sessionID, projectDirectory)
      // OpenCode moves an idle session on its own turn; the move's end wakes the next pass.
      if ((await host.sessionsWithin(location.directory, run.created_at)).length)
        return wait("Its session is moving to the project.")
      const left = await unsaved()
      if (left.length) return retain(left)
    }
    for (const directory of [
      ...(await host.loadedWithin(location.directory)),
      location.directory,
    ]) {
      const retired = await host.retire(directory)
      if (retired !== "evicted" && retired !== "not-loaded")
        return wait(
          retired === "active-session"
            ? "A session in the folder is still working."
            : "OpenCode still has the folder loaded.",
        )
    }
    await removeRunDirectory(root, location.directory)
    store.moveLocation(runID, location.state, "removed", now())
    return "removed"
  }
}
