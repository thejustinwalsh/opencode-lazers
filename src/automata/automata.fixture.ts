import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { WorktreeLocationRetirement } from "../runner/host.ts"
import { installIntegrationReviewSchema } from "../runner/integration-review/schema.ts"
import { RunnerStore } from "../runner/store.ts"
import { TaskRepository } from "../storage.ts"
import type { AutomataConfig } from "./contract.ts"
import { AutomataEngine } from "./engine.ts"
import type { AutomataHost, AutomataObservation, AutomataReply } from "./host.ts"
import { automataRoot, isWithin } from "./location.ts"
import { automataOperations } from "./operations.ts"
import { installAutomataSchema } from "./schema.ts"
import { AutomataStore } from "./store.ts"

export const at = (text: string) => Date.parse(text)
export const START = at("2026-11-29T08:00:00Z")

type Seen = Extract<AutomataObservation, { found: true }>
/**
 * `pendingInput`: the session holds its newest message. `background`: sessions it started, working.
 * `notices`: results it holds. `jobs`: its delegated work in the ledger.
 */
export type FakeSession = Omit<Seen, "pending" | "children" | "family"> & {
  notices: string[]
  pendingInput: boolean
  background: number
  /** Who took the session after the run was stopped: the host itself, or another's message. */
  continuedBy?: string
  continuedAt?: number
  agent: string
  model?: { providerID: string; id: string; variant?: string }
  directory: string
  messages: { id: string; text: string }[]
  reply?: AutomataReply
  failure?: string
}

/** A scripted OpenCode: sessions keyed by id, repeated ids answered with what they already are. */
export class FakeHost implements AutomataHost {
  sessions = new Map<string, FakeSession>()
  calls: string[] = []
  fail: Partial<Record<"create" | "prompt" | "observe" | "interrupt" | "move" | "retire", string>> =
    {}
  /** A move is admitted and lands later (`settleMoves`), as OpenCode's does. */
  deferMoves = false
  private moves: [string, string][] = []
  /** The call takes effect and its response is lost. */
  lose: Partial<Record<"create" | "prompt", boolean>> = {}
  constructor(readonly now: () => number) {}

  async create(input: Parameters<AutomataHost["create"]>[0]) {
    this.calls.push(`create ${input.id}`)
    if (this.fail.create) throw new Error(this.fail.create)
    if (!this.sessions.has(input.id))
      this.sessions.set(input.id, {
        found: true,
        busy: false,
        pendingInput: false,
        permissions: 0,
        forms: 0,
        background: 0,
        cutOff: false,
        jobs: [],
        notices: [],
        agent: input.agent,
        ...(input.model ? { model: input.model } : {}),
        directory: input.directory,
        messages: [],
      })
    if (this.lose.create) throw new Error("response lost")
  }
  async prompt(input: Parameters<AutomataHost["prompt"]>[0]) {
    this.calls.push(`prompt ${input.messageID}`)
    if (this.fail.prompt) throw new Error(this.fail.prompt)
    const session = this.sessions.get(input.sessionID)!
    // A wake: it ends the execution a restart cut off.
    session.cutOff = false
    if (!session.messages.some((message) => message.id === input.messageID)) {
      session.messages.push({ id: input.messageID, text: input.text })
      session.busy = true
      session.busyAt = this.now()
      delete session.outcome
    }
    if (this.lose.prompt) throw new Error("response lost")
  }
  async observe(id: string): Promise<AutomataObservation> {
    if (this.fail.observe) throw new Error(this.fail.observe)
    const session = this.sessions.get(id)
    if (!session) return { found: false }
    const { pendingInput, background, notices, ...seen } = session
    return {
      ...seen,
      family: [id, ...Array.from({ length: background }, (_, i) => `ses_child_${i}`)],
      pending: [
        ...(pendingInput
          ? [
              {
                id: session.messages.at(-1)?.id ?? "msg_other",
                kind: "input" as const,
                createdAt: 0,
              },
            ]
          : []),
        ...notices.map((notice) => ({ id: notice, kind: "notice" as const, createdAt: 0 })),
      ],
      children: Array.from({ length: background }, (_, i) => ({
        id: `ses_child_${i}`,
        directory: session.directory,
        createdAt: 0,
        executing: true,
      })),
    }
  }
  async cancelInput(id: string, inputID: string) {
    this.calls.push(`cancel ${inputID}`)
    const session = this.sessions.get(id)!
    if (session.notices.includes(inputID))
      session.notices = session.notices.filter((notice) => notice !== inputID)
    else session.pendingInput = false
  }
  async inputs(_id: string, _messageID: string): Promise<string[]> {
    return []
  }
  async continuedAt(id: string) {
    const session = this.sessions.get(id)
    return session?.continuedBy && session.continuedBy !== "host"
      ? (session.continuedAt ?? this.now())
      : undefined
  }
  async stopInputs(sessionID: string) {
    const session = this.sessions.get(sessionID)
    return session
      ? [...session.notices, ...session.messages.slice(-1).map((message) => message.id)]
      : []
  }
  async ownsStoppedSession(
    _rootID: string,
    sessionID: string,
    stop: import("./host.ts").StopPoint,
  ) {
    const current = this.sessions.get(sessionID)
    return (
      stop.sessions?.includes(sessionID) === true &&
      (!current?.continuedBy || current.continuedBy === "host")
    )
  }
  async took(id: string, messageID: string) {
    const session = this.sessions.get(id)
    return (
      session !== undefined &&
      !session.pendingInput &&
      session.messages.some((message) => message.id === messageID)
    )
  }
  async cancelJob(jobID: string) {
    this.calls.push(`job ${jobID}`)
    for (const session of this.sessions.values())
      session.jobs = session.jobs.filter((job) => job.id !== jobID)
  }
  async directoryOf(id: string) {
    return this.sessions.get(id)?.directory
  }
  async reply(id: string) {
    return this.sessions.get(id)?.reply
  }
  async failure(id: string) {
    return this.sessions.get(id)?.failure
  }
  async interrupt(id: string) {
    this.calls.push(`interrupt ${id}`)
    if (this.fail.interrupt) throw new Error(this.fail.interrupt)
    if (this.sessions.get(id)?.busy) this.finish(id, "interrupted")
  }
  retirement: WorktreeLocationRetirement = "evicted"
  async retire(directory: string) {
    this.calls.push(`retire ${directory}`)
    if (this.fail.retire) throw new Error(this.fail.retire)
    return this.loaded.get(directory) ?? this.retirement
  }
  async move(id: string, directory: string) {
    this.calls.push(`move ${id}`)
    if (this.fail.move) throw new Error(this.fail.move)
    // Running its control input ends the execution a restart cut off.
    this.sessions.get(id)!.cutOff = false
    if (this.deferMoves) {
      this.moves.push([id, directory])
      this.sessions.get(id)!.pendingInput = true
    } else this.sessions.get(id)!.directory = directory
  }
  async sessionsWithin(folder: string) {
    return [...this.sessions].flatMap(([id, session]) =>
      isWithin(folder, session.directory) ? [id] : [],
    )
  }
  /** Locations loaded in or below a folder, and what retiring each answers. */
  loaded = new Map<string, WorktreeLocationRetirement>()
  async loadedWithin(folder: string) {
    return [...this.loaded.keys()].filter((directory) => isWithin(folder, directory))
  }
  settleMoves() {
    for (const [id, directory] of this.moves.splice(0)) {
      this.sessions.get(id)!.directory = directory
      this.sessions.get(id)!.pendingInput = false
    }
  }

  finish(id: string, outcome: "succeeded" | "failed" | "interrupted", text = "Done.") {
    const session = this.sessions.get(id)!
    session.busy = false
    session.permissions = 0
    session.forms = 0
    session.idleAt = this.now()
    session.outcome = outcome
    session.reply = {
      text,
      model: session.model ?? { providerID: "provider", id: "default" },
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 5,
    }
  }
}

export const config = (change: Partial<AutomataConfig> = {}): AutomataConfig => ({
  name: "Dependency watch",
  kind: "artifact",
  prompt: "Check for outdated dependencies.",
  model: null,
  schedule: { kind: "daily", time: "09:00" },
  timezone: "UTC",
  location: { kind: "project" },
  taskID: null,
  ...change,
})

export function automataFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lazers-automata-")))
  const project = join(root, "project")
  mkdirSync(project)
  const path = join(root, "data", "tasks.sqlite")
  const clock = { now: START }
  const now = () => clock.now
  const host = new FakeHost(now)
  const repositories: TaskRepository[] = []
  /** Another process: its own connection, store and engine over the same file and host. */
  const open = () => {
    const repository = new TaskRepository(path, project)
    repositories.push(repository)
    const runner = new RunnerStore(repository)
    installAutomataSchema(repository)
    repository.atomic(installIntegrationReviewSchema)
    const store = new AutomataStore(repository)
    const errors: unknown[] = []
    const engine = new AutomataEngine({
      store,
      host,
      now,
      projectDirectory: project,
      root: automataRoot(path),
      title: (value) => `LZ · ${value.name}`,
      task: (id) => ({ id, reference: "LZ-1" }),
      onError: (error) => errors.push(error),
    })
    const operations = automataOperations({
      store,
      engine,
      projectID: "prj",
      wake: () => {},
      now,
      databasePath: path,
    })
    return { repository, runner, store, engine, operations, errors }
  }
  mkdirSync(join(root, "data"))
  const first = open()
  const create = async (change: Partial<AutomataConfig> = {}, on = first) => {
    const id = crypto.randomUUID()
    const saved = await on.operations.save({ id, expectedRevision: 0, config: config(change) })
    if (!saved.ok) throw new Error(saved.message)
    return id
  }
  return {
    ...first,
    root,
    project,
    path,
    clock,
    host,
    open,
    create,
    runs: (id: string) => first.store.runsBefore(id, Number.MAX_SAFE_INTEGER, 100),
    close() {
      for (const repository of repositories) repository.close()
      rmSync(root, { recursive: true, force: true })
    },
  }
}
