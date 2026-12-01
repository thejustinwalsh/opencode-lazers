import { afterEach, expect } from "bun:test"
import { installExtensions } from "../../src/storage/installation/contract.ts"
import { integrationReviewInstallationExtension } from "../../src/storage/installation/integration-review.ts"
import { withFallowConfig } from "../runner/fallow-config.ts"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { validProposal } from "../proposal.ts"
import { TaskRepository } from "../../src/storage.ts"
import type { HostSession, RunnerHost, WorkerInstruction } from "../../src/runner/host.ts"
import type { OutcomeInboxEntry } from "../../src/runner/inbox.ts"
import { TaskRuntime } from "../../src/runner/runtime.ts"
import { RunnerStore } from "../../src/runner/store.ts"
import { git } from "../../src/runner/artifacts.ts"
import type { RetainedDependencyInstaller } from "../../src/runner/retained-verification/isolation.ts"

type Mode = "failed-task" | "blocked-combined"
export type TestFixture = ReturnType<typeof fixture>

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

export function fixture(
  mode: Mode,
  sharedAssertionID?: string,
  options: {
    cancelledSibling?: boolean
    manualTicks?: boolean
    taskTiming?: { inactivityTimeoutMs: number; hardTimeoutMs: number }
    verificationTimeoutDefaults?: { inactivityTimeoutMs: number; hardTimeoutMs: number }
    taskCommand?: string
    taskChecks?: { id: string; command: string }[]
    combinedCommand?: string
    skipCombinedCheck?: boolean
    combinedCheckID?: string
    committedFiles?: Record<string, string>
    retainedDependencyInstaller?: RetainedDependencyInstaller
    allowUnsettledActivityShutdown?: boolean
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "lazers-adopt-descendant-"))
  const worktreeParent = `${realpathSync(root)}.worktrees`
  const data = mkdtempSync(join(tmpdir(), "lazers-adopt-data-"))
  git(root, ["init", "--initial-branch=main"])
  writeFileSync(join(root, "seed.txt"), "baseline\n")
  for (const [path, contents] of Object.entries(options.committedFiles ?? {})) {
    const target = join(root, path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, contents)
  }
  git(root, ["add", "seed.txt"])
  if (Object.keys(options.committedFiles ?? {}).length)
    git(root, ["add", ...Object.keys(options.committedFiles!)])
  git(root, [
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-m",
    "baseline",
  ])
  const base = git(root, ["rev-parse", "HEAD"])
  const repositoryPath = join(data, "tasks.sqlite")
  const taskLog = join(data, "task-checks.log")
  const graphLog = join(data, "graph-checks.log")
  const taskGate = join(data, "task-check-gate")
  const taskStarted = join(data, "task-check-started")
  const taskRelease = join(data, "task-check-release")
  const taskTimeoutGate = join(data, "task-check-timeout-gate")
  const mutationGate = join(data, "task-check-mutation-gate")
  const graphGate = join(data, "graph-check-gate")
  const graphStarted = join(data, "graph-check-started")
  const graphRelease = join(data, "graph-check-release")
  const initialValue = mode === "failed-task" ? "bad" : "old"
  const repository = new TaskRepository(repositoryPath, root)
  installExtensions(repository, [integrationReviewInstallationExtension])
  const store = new RunnerStore(repository)
  const taskCommand =
    mode === "failed-task"
      ? `if [ -f '${taskGate}' ]; then printf started > '${taskStarted}'; while [ ! -f '${taskRelease}' ]; do sleep 0.01; done; fi; if [ -f '${taskTimeoutGate}' ]; then sleep 3; fi; if [ -f '${mutationGate}' ]; then printf mutated > result.txt; exit 0; fi; printf x >> '${taskLog}'; test "$(cat result.txt)" = good`
      : `printf x >> '${taskLog}'; test -s result.txt`
  const authoredTaskCommand = options.taskCommand ?? taskCommand
  const graphCommand =
    options.combinedCommand ??
    `if [ -f '${graphGate}' ]; then printf started > '${graphStarted}'; while [ ! -f '${graphRelease}' ]; do sleep 0.01; done; fi; printf x >> '${graphLog}'; test "$(cat result.txt)" = good`
  const combinedCheckID = options.combinedCheckID ?? "combined-check"
  const task = (() => {
    const proposal = validProposal()
    proposal.objective = "Verify an adopted committed descendant"
    proposal.writeScope = ["result.txt"]
    proposal.protectedScope = ["unauthorized-worker.txt"]
    proposal.verification = (
      options.taskChecks ?? [{ id: "task-check", command: authoredTaskCommand }]
    ).map((check) => ({
      ...check,
      ...(options.taskChecks && mode === "failed-task"
        ? { command: `test "$(cat result.txt)" = good && ${check.command}` }
        : {}),
      timeoutMs: 60_000,
      ...options.taskTiming,
    }))
    proposal.acceptance = [
      {
        id: "task-result",
        assertion: "The task result satisfies its fresh check",
        evidence: [{ kind: "verification", verificationID: proposal.verification[0]!.id }],
      },
    ]
    if (sharedAssertionID) proposal.acceptance[0]!.id = sharedAssertionID
    proposal.limits.maxRepairAttempts = 0
    return repository.insert({
      schemaVersion: 1,
      id: crypto.randomUUID(),
      revision: 1,
      status: "submitted",
      createdAt: new Date().toISOString(),
      provenance: {
        projectID: "project",
        projectDirectory: root,
        workspaceDirectory: root,
        sessionID: "owner",
        startingRevision: { kind: "git" as const, commit: base },
      },
      proposal,
    })
  })()
  const taskAcceptance = [
    {
      id: sharedAssertionID ?? "combined-result",
      assertion: "The reviewed combined artifact contains the repaired result",
      evidence: options.skipCombinedCheck
        ? []
        : [{ kind: "verification" as const, verificationID: combinedCheckID }],
    },
  ]
  const events: string[] = []
  const sessions = new Map<string, HostSession>()
  const sessionReads: { id: string; messages: boolean }[] = []
  const instructionWrites: { sessionID: string; key: string; text: string }[] = []
  const instructions = new Map<string, Map<string, string>>()
  const inbox = new Map<string, OutcomeInboxEntry[]>()
  let adoptionStarted = false
  const adoptionWrites = { sessions: 0, prompts: 0, instructions: 0 }
  let loseNextWorktreeResponse = false
  let observationGate:
    | { promise: Promise<HostSession | null>; resolve: (session: HostSession | null) => void }
    | undefined
  let workerSessionHook: { remaining: number; action: () => void } | undefined
  const ownerSession: HostSession = {
    id: "owner",
    projectID: "project",
    directory: root,
    agent: "architect",
    archived: false,
    busy: false,
    pendingInput: false,
    pendingPermissions: 0,
    pendingForms: 0,

    model: { providerID: "fixture", id: "architect" },
    tokens: null,
    tools: 0,
    cost: null,
    messages: [],
  }
  sessions.set(ownerSession.id, ownerSession)
  const rejectAdoptionInstructionUpdate = (): never => {
    adoptionWrites.instructions++
    events.push("adoption-instruction-write")
    throw new Error("Descendant adoption must not update worker instructions")
  }
  const instructionEffectMatches = (input: WorkerInstruction, payload: string) => {
    const value = JSON.parse(payload) as { key?: string; text?: string }
    return value.key === input.key && value.text === input.text
  }
  const requireInstructionEffect = (input: WorkerInstruction) => {
    const effect = store
      .effects(submitted.planID)
      .findLast(
        (item) =>
          item.kind === "scope-instruction" && instructionEffectMatches(input, item.payload),
      )
    expect(effect?.state).toMatch(/intended|uncertain/)
  }
  const instructionTargetIsOwned = (target: HostSession | undefined, input: WorkerInstruction) =>
    Boolean(
      target &&
      !target.archived &&
      target.projectID === input.projectID &&
      target.directory === input.directory &&
      target.metadata?.lazersAttemptID === input.attemptID,
    )
  const requireInstructionTarget = (input: WorkerInstruction) => {
    if (!instructionTargetIsOwned(sessions.get(input.sessionID), input))
      throw new Error("Scope instruction target is not the owned worker attempt")
  }
  const saveInstruction = (input: WorkerInstruction) => {
    const sessionInstructions = instructions.get(input.sessionID) ?? new Map<string, string>()
    if (sessionInstructions.get(input.key) === input.text) return
    sessionInstructions.set(input.key, input.text)
    instructions.set(input.sessionID, sessionInstructions)
    events.push(`instruction:${input.key}`)
  }
  const host: RunnerHost = {
    workerModel: async () => ({ providerID: "fixture", id: "worker" }),
    worktree: async ({ directory, base: commit }) => {
      mkdirSync(dirname(directory), { recursive: true })
      git(root, ["worktree", "add", "--detach", directory, commit])
      const actual = realpathSync(directory)
      events.push(`worktree:${actual}`)
      if (loseNextWorktreeResponse) {
        loseNextWorktreeResponse = false
        throw new Error("worktree response lost after creation")
      }
      return actual
    },
    worktrees: async () =>
      git(root, ["worktree", "list", "--porcelain"])
        .split("\n")
        .filter((line) => line.startsWith("worktree "))
        .map((line) => line.slice("worktree ".length)),
    removeWorktree: async (directory) => {
      git(root, ["worktree", "remove", directory])
      events.push(`remove:${directory}`)
    },
    session: async (id, options) => {
      sessionReads.push({ id, messages: options?.messages === true })
      if (observationGate && id !== "owner") return observationGate.promise
      if (id !== "owner" && workerSessionHook) {
        workerSessionHook.remaining--
        if (workerSessionHook.remaining === 0) {
          const hook = workerSessionHook.action
          workerSessionHook = undefined
          hook()
        }
      }
      const session = structuredClone(sessions.get(id) ?? null)
      if (session && id !== "owner") {
        if (!options?.messages) delete session.turn
        if (session.pendingInput === false) delete session.pendingInput
        if (session.pendingPermissions === 0) delete session.pendingPermissions
        if (session.pendingForms === 0) delete session.pendingForms
      }
      return session
    },
    outcomeInbox: async (sessionID) => structuredClone(inbox.get(sessionID) ?? []),
    architectInputPage: async (sessionID) => ({
      inbox: (inbox.get(sessionID) ?? []).map((entry) => ({
        id: entry.id,
        type: entry.type,
        ...(entry.delivery ? { delivery: entry.delivery } : {}),
        ...(entry.metadata ? { metadata: entry.metadata } : {}),
      })),
      messages: (sessions.get(sessionID)?.messages ?? []).map((message) => ({
        id: message.id,
        type: message.type ?? "user",
        ...(message.metadata ? { metadata: message.metadata } : {}),
      })),
      nextCursor: null,
    }),
    cancelOutcome: async ({ sessionID, inboxID }) => {
      inbox.set(
        sessionID,
        (inbox.get(sessionID) ?? []).filter((entry) => entry.id !== inboxID),
      )
    },
    create: async (input) => {
      if (adoptionStarted) {
        adoptionWrites.sessions++
        events.push("adoption-session-write")
        throw new Error("Descendant adoption must not create a worker session")
      }
      events.push(`create:${input.id}`)
      sessions.set(input.id, {
        id: input.id,
        parentID: input.parentID,
        projectID: "project",
        directory: input.directory,
        agent: input.agent,
        metadata: { lazersAttemptID: input.attemptID },
        model: input.model,
        archived: false,
        busy: false,
        pendingInput: false,
        pendingPermissions: 0,
        pendingForms: 0,

        tokens: null,
        tools: 0,
        cost: null,
        messages: [],
      })
    },
    createArchitect: async () => {
      throw new Error("Adoption must not create an Architect session")
    },
    prompt: async (input) => {
      if (adoptionStarted) {
        adoptionWrites.prompts++
        events.push("adoption-prompt-write")
        throw new Error("Descendant adoption must not prompt a worker")
      }
      events.push(`prompt:${input.id}`)
      const session = sessions.get(input.sessionID)!
      writeFileSync(join(input.directory, "result.txt"), `${initialValue}\n`)
      git(input.directory, ["add", "result.txt"])
      git(input.directory, [
        "-c",
        "user.name=fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-m",
        "initial worker artifact",
      ])
      session.messages.push({ id: input.id, text: input.text })
      session.busy = false
      session.pendingInput = false
      session.outcome = "succeeded"
      session.turn = { inputID: input.id, state: "completed" }
    },
    updateInstruction: async (input) => {
      if (adoptionStarted) rejectAdoptionInstructionUpdate()
      instructionWrites.push({ sessionID: input.sessionID, key: input.key, text: input.text })
      requireInstructionEffect(input)
      requireInstructionTarget(input)
      saveInstruction(input)
    },
    notify: async (input) => {
      events.push(`notify:${input.id}`)
      const entries = inbox.get(input.sessionID) ?? []
      if (!entries.some((entry) => entry.id === input.id))
        entries.push({
          id: input.id,
          type: "synthetic",
          delivery: "queue",
          ...(input.metadata ? { metadata: input.metadata } : {}),
        })
      inbox.set(input.sessionID, entries)
    },
    interrupt: async (id) => {
      const session = sessions.get(id)
      if (session) {
        session.busy = false
        session.outcome = "interrupted"
      }
    },
  }
  const cancelledSibling = options.cancelledSibling
    ? repository.insert({
        ...task,
        id: crypto.randomUUID(),
        proposal: { ...task.proposal, writeScope: ["cancelled.txt"] },
      })
    : undefined
  const planInput = {
    requestID: "adoption-test-plan",
    objective: "Verify and accept an explicitly reviewed descendant without another worker turn",
    workspaceMode: "isolated" as const,
    baseCommit: base,
    workerModel: { providerID: "fixture", id: "worker" },
    nodes: [
      { taskID: task.id, revision: 1 as const },
      ...(cancelledSibling ? [{ taskID: cancelledSibling.id, revision: 1 as const }] : []),
    ],
    dependencies: [],
    integrationOrder: [task.id, ...(cancelledSibling ? [cancelledSibling.id] : [])],
    verification: options.skipCombinedCheck
      ? []
      : [{ id: combinedCheckID, command: graphCommand, timeoutMs: 5000 }],
    acceptance: taskAcceptance,
  }
  const submitted = store.submit(planInput, "owner") as { planID: string }
  if (cancelledSibling) {
    // A deliberate cancellation: its intent precedes the move, as `requestTaskCancel` records it.
    store.record(submitted.planID, cancelledSibling.id, "TASK_CANCEL_REQUESTED", {
      caller: "owner",
      attemptID: null,
    })
    store.move(submitted.planID, cancelledSibling.id, "CANCEL")
  }
  const runtimeOptions = (verificationTimeoutDefaults = options.verificationTimeoutDefaults) => ({
    ...(options.manualTicks ? { requestTick: () => Promise.resolve() } : {}),
    ...(verificationTimeoutDefaults ? { verificationTimeoutDefaults } : {}),
    ...(options.retainedDependencyInstaller
      ? { retainedDependencyInstaller: options.retainedDependencyInstaller }
      : {}),
  })
  const guardAdoptionWrites = (runtime: TaskRuntime) => {
    const command = runtime.command.bind(runtime)
    runtime.command = async (input, caller) => {
      if (
        typeof input === "object" &&
        input !== null &&
        "action" in input &&
        input.action === "adopt-descendant"
      )
        adoptionStarted = true
      return command(input, caller)
    }
  }
  const runtime = new TaskRuntime(
    withFallowConfig(store),
    host,
    "project",
    undefined,
    runtimeOptions(),
  )
  guardAdoptionWrites(runtime)
  const f = {
    root,
    data,
    base,
    task,
    taskLog,
    graphLog,
    taskGate,
    taskStarted,
    taskRelease,
    taskTimeoutGate,
    mutationGate,
    graphGate,
    graphStarted,
    graphRelease,
    initialValue,
    repositoryPath,
    repository,
    store,
    events,
    sessions,
    sessionReads,
    instructionWrites,
    get adoptionWrites() {
      return { ...adoptionWrites }
    },
    host,
    planID: submitted.planID,
    planInput,
    runtime,
    get loseNextWorktreeResponse() {
      return loseNextWorktreeResponse
    },
    set loseNextWorktreeResponse(value: boolean) {
      loseNextWorktreeResponse = value
    },
    setObservationGate() {
      let resolve!: (session: HostSession | null) => void
      const promise = new Promise<HostSession | null>((done) => {
        resolve = done
      })
      observationGate = { promise, resolve }
      return (session: HostSession | null) => {
        observationGate?.resolve(session)
        observationGate = undefined
      }
    },
    setWorkerSessionHook(calls: number, action: () => void) {
      workerSessionHook = { remaining: calls, action }
    },
    async useProjectID(projectID: string) {
      await f.runtime.stop()
      f.store.releaseLease(f.runtime.owner)
      for (const session of sessions.values()) session.projectID = projectID
      f.runtime = new TaskRuntime(f.store, host, projectID, undefined, runtimeOptions())
      guardAdoptionWrites(f.runtime)
    },
    async reopen(verificationTimeoutDefaults = options.verificationTimeoutDefaults) {
      try {
        await f.runtime.stop()
      } catch (error) {
        if (!options.allowUnsettledActivityShutdown) throw error
      }
      f.repository.close()
      f.repository = new TaskRepository(repositoryPath, root)
      f.store = new RunnerStore(f.repository)
      f.store.atomic((db) => db.query("UPDATE runner_leases SET expires_at=0").run())
      f.runtime = new TaskRuntime(
        f.store,
        host,
        "project",
        undefined,
        runtimeOptions(verificationTimeoutDefaults),
      )
      guardAdoptionWrites(f.runtime)
    },
  }
  cleanups.push(async () => {
    // A failed assertion can skip a test's explicit release while a tick is waiting on it.
    observationGate?.resolve(null)
    observationGate = undefined
    try {
      await f.runtime.stop()
    } catch (error) {
      if (!options.allowUnsettledActivityShutdown) throw error
    }
    try {
      for (const directory of await host.worktrees())
        if (
          existsSync(directory) &&
          (!existsSync(root) || realpathSync(directory) !== realpathSync(root))
        ) {
          try {
            git(root, ["worktree", "remove", "--force", directory])
          } catch {
            rmSync(directory, { recursive: true, force: true })
          }
        }
    } catch {
      // The temporary repository may already have been removed.
    }
    f.repository.close()
    rmSync(worktreeParent, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
    rmSync(data, { recursive: true, force: true })
  })
  return f
}
