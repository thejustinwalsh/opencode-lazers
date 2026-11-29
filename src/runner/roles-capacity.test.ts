import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Session } from "@opencode/schema/session"
import type { Plugin } from "@opencode/plugin/effect"
import { DateTime, Effect, Queue, Stream } from "effect"
import { TaskRepository } from "../storage.ts"
import { setProjectSetting } from "../projects/settings.ts"
import { RunnerStore } from "./store.ts"
import { DelegatedAgentCapacity } from "./delegated-agent-capacity.ts"
import { registerWorker } from "./roles.ts"
import { validProposal } from "../../test/proposal.ts"

type Hook = (call: never) => Effect.Effect<void>

async function eventually(predicate: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 2000
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error("Native lifecycle observation did not settle")
    await Bun.sleep(5)
  }
}

async function registered(
  run: (f: {
    repository: TaskRepository
    capacity: DelegatedAgentCapacity
    before: Hook
    after: Hook
    events: Queue.Queue<unknown>
    observed: { busy?: DateTime.Utc }
    waiters: Array<{ finish: () => void; signal: AbortSignal }>
  }) => Promise<void>,
) {
  const root = mkdtempSync(join(tmpdir(), "lazers-native-capacity-"))
  const repository = new TaskRepository(join(root, "tasks.sqlite"), root)
  const store = new RunnerStore(repository)
  const capacity = new DelegatedAgentCapacity(repository, "native-capacity-test")
  await capacity.ready()
  const events = Effect.runSync(Queue.unbounded<unknown>())
  const observed: { busy?: DateTime.Utc } = {}
  const waiters: Array<{ finish: () => void; signal: AbortSignal }> = []
  let before!: Hook
  let after!: Hook
  const ctx = {
    agent: { transform: () => Effect.void },
    tool: {
      hook: (name: string, hook: Hook) => {
        if (name === "execute.before") before = hook
        if (name === "execute.after") after = hook
        return Effect.void
      },
    },
    session: {
      hook: () => Effect.void,
      get: () => Effect.succeed({ time: observed }),
      wait: () =>
        Effect.promise((signal) => new Promise<void>((finish) => waiters.push({ finish, signal }))),
    },
    event: { subscribe: () => Stream.fromQueue(events) },
  } as unknown as Plugin.Context
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* registerWorker(ctx, store, undefined, capacity)
          yield* Effect.promise(() =>
            run({ repository, capacity, before, after, events, observed, waiters }),
          )
        }),
      ),
    )
  } finally {
    repository.close()
    rmSync(root, { recursive: true, force: true })
  }
  return waiters
}

const parent = Session.ID.create()
const child = Session.ID.create()
function registerManagedParent(repository: TaskRepository) {
  const taskID = crypto.randomUUID()
  const planID = crypto.randomUUID()
  repository.insert({
    schemaVersion: 1,
    id: taskID,
    revision: 1,
    status: "submitted",
    createdAt: new Date().toISOString(),
    provenance: {
      projectID: "native-capacity-test",
      projectDirectory: repository.projectDirectory,
      workspaceDirectory: repository.projectDirectory,
      sessionID: parent,
      startingRevision: { kind: "unborn" },
    },
    proposal: validProposal(),
  })
  repository.atomic((db) => {
    db.query(
      `INSERT INTO runner_plans(id,project_directory,owner,revision,version,state,body)
       VALUES(?,?,?,?,?,?,?)`,
    ).run(planID, repository.projectDirectory, parent, 1, 1, "running", "{}")
    db.query(
      `INSERT INTO runner_nodes(
         plan_id,task_id,spec_revision,ordinal,state,version,snapshot,machine_version
       ) VALUES(?,?,?,?,?,?,?,?)`,
    ).run(planID, taskID, 1, 0, "running", 1, "{}", "1")
    db.query(
      `INSERT INTO runner_attempts(
         id,plan_id,project_directory,task_id,number,session_id,message_id,workspace,
         base_commit,policy,state,started_at
       ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      crypto.randomUUID(),
      planID,
      repository.projectDirectory,
      taskID,
      1,
      parent,
      crypto.randomUUID(),
      repository.projectDirectory,
      "a".repeat(40),
      "{}",
      "running",
      Date.now(),
    )
  })
}

const call = (id: string, agent = "architect", sessionID?: string) => ({
  sessionID: parent,
  agent,
  tool: "subagent",
  id,
  input: {
    agent: "research",
    description: "native helper",
    background: true,
    ...(sessionID ? { sessionID } : {}),
  },
})

test("fresh Architect research is exempt without a plan, unrelated Build research is excluded", async () => {
  await registered(async (f) => {
    await Effect.runPromise(f.before(call("outside", "build") as never))
    expect(await f.capacity.settings()).toMatchObject({ active: 0 })
    await Effect.runPromise(f.before(call("fresh") as never))
    expect(await f.capacity.settings()).toMatchObject({ active: 0 })
  })
})

test("direct Architect helpers execute even while the scheduler capacity is full", async () => {
  await registered(async (f) => {
    setProjectSetting(f.repository, "native-capacity-test", "limit", 1)
    const managedRequest = await f.capacity.ensureNativeQueued({
      parentSessionID: "managed-parent",
      toolCallID: "managed-helper",
      agent: "research",
      description: "scheduler-owned helper",
    })
    await f.capacity.waitForNative(managedRequest, AbortSignal.timeout(2_000))
    expect(await f.capacity.settings()).toMatchObject({ active: 1, limit: 1 })

    await Effect.runPromise(f.before(call("architect-helper") as never))

    expect(await f.capacity.settings()).toMatchObject({ active: 1, queued: 0 })
  })
})

test("a native admission is released when the subagent never starts", async () => {
  await registered(async (f) => {
    const request = await f.capacity.ensureNativeQueued({
      parentSessionID: parent,
      toolCallID: "never-started",
      agent: "research",
      description: "no child session",
    })
    await f.capacity.waitForNative(request, AbortSignal.timeout(2_000))
    expect(await f.capacity.settings()).toMatchObject({ active: 1 })

    await Effect.runPromise(
      f.after({
        sessionID: parent,
        agent: "architect",
        tool: "subagent",
        id: "never-started",
        input: { agent: "research", description: "no child session" },
        status: "error",
        error: { message: "Failed to prompt subagent:" },
      } as never),
    )

    expect(await f.capacity.settings()).toMatchObject({ active: 0 })
  })
})

test("a newly created idle child cannot release its first execution before prompting", async () => {
  await registered(async (f) => {
    registerManagedParent(f.repository)
    await Effect.runPromise(f.before(call("created", "lazers-implementor") as never))
    await Effect.runPromise(
      Queue.offer(f.events, {
        type: "session.created",
        data: { sessionID: child, parentID: parent, agent: "research", title: "native helper" },
      }),
    )
    await eventually(async () => Boolean(await f.capacity.nativeExecution(child)))
    await Bun.sleep(170)
    expect(f.waiters).toHaveLength(0)
    expect(await f.capacity.settings()).toMatchObject({ active: 1 })
    // The real native tool result, not child creation, confirms which child ran.
    f.observed.busy = DateTime.makeUnsafe(Date.now() + 1)
    await Effect.runPromise(
      f.after({
        ...call("created"),
        status: "completed",
        result: { metadata: { sessionID: child, status: "running" } },
      } as never),
    )
    await eventually(() => f.waiters.length === 1)
    expect(await f.capacity.settings()).toMatchObject({ active: 1 })
    // Missing completion event: the native wait is sufficient for this generation.
    f.waiters[0]!.finish()
    await eventually(async () => (await f.capacity.settings()).active === 0)
  })
})

test.each([false, true])(
  "a delayed wait cannot release followup B (A released: %s)",
  async (released) => {
    const waiters = await registered(async (f) => {
      registerManagedParent(f.repository)
      await Effect.runPromise(f.before(call("A", "lazers-implementor") as never))
      f.observed.busy = DateTime.makeUnsafe(Date.now() + 1)
      await Effect.runPromise(
        f.after({
          ...call("A"),
          status: "completed",
          result: { metadata: { sessionID: child, status: "running" } },
        } as never),
      )
      await eventually(() => f.waiters.length === 1)
      const a = (await f.capacity.nativeExecution(child))!
      // A failed; a new call starts B before A's delayed waiter replies.
      if (released) await f.capacity.releaseNativeRequest(a.id)
      await Effect.runPromise(f.before(call("B", "lazers-implementor", child) as never))
      const b = (await f.capacity.nativeExecution(child))!
      expect(b.id === a.id).toBe(!released)
      expect(b.key).not.toBe(a.key)
      if (released) f.observed.busy = DateTime.makeUnsafe(Date.now() + 1)
      else {
        // A running-child followup joins the first loop: native time.busy stays
        // unchanged, and time.idle does not exist until that first loop finishes.
        expect(b.createdAt).toBe(a.createdAt)
      }
      await Effect.runPromise(
        f.after({
          ...call("B", "architect", child),
          status: "completed",
          result: { metadata: { sessionID: child, status: "running" } },
        } as never),
      )
      await eventually(() => f.waiters.length === 2)
      f.waiters[0]!.finish()
      await Bun.sleep(10)
      expect(await f.capacity.nativeExecution(child)).toMatchObject({ id: b.id })
      expect(await f.capacity.settings()).toMatchObject({ active: 1 })
      // A late event is just a wake; it cannot settle B by child ID.
      await Effect.runPromise(
        Queue.offer(f.events, {
          type: "session.execution.failed",
          data: { sessionID: child },
        }),
      )
      await Bun.sleep(10)
      expect(await f.capacity.settings()).toMatchObject({ active: 1 })
      if (!released) {
        f.waiters[1]!.finish()
        await eventually(async () => (await f.capacity.settings()).active === 0)
      }
    })
    if (released) expect(waiters[1]!.signal.aborted).toBe(true)
    // Even a promise resolving after plugin disposal cannot touch the closed store.
    waiters[1]!.finish()
    await Bun.sleep(0)
  },
)
