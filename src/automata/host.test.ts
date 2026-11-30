import { afterEach, describe, expect, test } from "bun:test"
import { DateTime, Effect } from "effect"
import { nativeHost, type NativeInboxClient } from "../runner/native.ts"
import { automataFixture } from "./automata.fixture.ts"
import { decideRun } from "./engine.ts"
import { automataHost } from "./host.ts"

const open: ReturnType<typeof automataFixture>[] = []
afterEach(() => {
  while (open.length) open.pop()!.close()
})

const at = (ms: number) => DateTime.makeUnsafe(ms)
const idle = { time: { updated: at(90), busy: at(50), idle: at(90) }, outcome: "succeeded" }
const busy = { time: { updated: at(50), busy: at(50) } }
const DONE = { prompted_at: 40, message_id: "msg_run" }

/**
 * The Automata host over the real native adapter and a scripted OpenCode client: sessions by id,
 * the active map, inboxes, and what each loaded location holds.
 */
function scripted(
  input: {
    run?: object[]
    /** Child sessions, by parent. */
    children?: Record<string, { id: string; directory?: string; time?: object }[]>
    active?: string[]
    inbox?: string[]
    /** The job ledger: undelivered jobs, by the session each reports to. */
    jobs?: { id: string; sessionID: string; childSessionID?: string; status?: string }[]
    delegated?: string[]
    permissions?: string[]
    forms?: string[]
    loaded?: string[]
    messages?: unknown[]
    evict?: () => void
    /** Sessions other than the run's. */
    sessions?: Record<string, object>
    /** Every session of the service, newest change first. */
    inventory?: { id: string; directory: string; updated: number }[]
    /** Inputs the run's session took. */
    taken?: string[]
    lookupFails?: boolean
  } = {},
) {
  const f = automataFixture()
  open.push(f)
  const calls: string[] = []
  const reads = { run: 0 }
  const states = input.run ?? [idle]
  const state = {
    active: input.active ?? [],
    inbox: input.inbox ?? [],
    jobs: input.jobs ?? [],
    order: [] as string[],
    loaded: input.loaded ?? [f.project],
  }
  const info = (id: string) => ({
    id,
    projectID: "prj",
    agent: "lazers-automata",
    location: { directory: f.project },
    tokens: { input: 70, output: 8, reasoning: 0, cache: { read: 5, write: 0 } },
    ...(id === "ses_run"
      ? states[Math.min(reads.run++, states.length - 1)]
      : (input.sessions?.[id] ?? idle)),
  })
  const scoped = (data: unknown[]) => async (value: { location: { directory: string } }) => ({
    location: value.location,
    data: value.location.directory === f.project ? data : [],
  })
  const activeNow = () =>
    Object.fromEntries(state.active.map((id) => [id, { type: "running" }] as const))
  const client = {
    server: { info: async () => ({ pid: 42, version: "2.4.2" }) },
    session: {
      active: async () => {
        state.order.push("active")
        return activeNow()
      },
      list: async ({ parentID, cursor }: { parentID?: string; cursor?: string }) => {
        // One child per page: every page is read.
        const all: { id: string; directory?: string; time?: object }[] = parentID
          ? (input.children?.[parentID] ?? [])
          : (input.inventory ?? []).map(({ updated, ...entry }) => ({
              ...entry,
              time: { updated },
            }))
        if (!parentID) calls.push(`page ${cursor ?? 0}`)
        const index = cursor ? Number(cursor) : 0
        return {
          data: all.slice(index, index + 1).map(({ id, directory, time }) => ({
            id,
            location: { directory: directory ?? f.project },
            time: time ?? { created: 1, updated: 1 },
          })),
          cursor: index + 1 < all.length ? { next: String(index + 1) } : {},
        }
      },
      get: async ({ sessionID }: { sessionID: string }) => info(sessionID),
      message: {
        get: async ({ messageID }: { messageID: string }) => {
          if (input.lookupFails) throw new Error("unreachable")
          if (!input.taken?.includes(messageID))
            throw Object.assign(new Error("missing"), { _tag: "MessageNotFoundError" })
          return { id: messageID }
        },
      },
      inbox: {
        list: async () =>
          state.inbox.map((id) =>
            id.startsWith("msg_notice") || id.startsWith("msg_worker")
              ? {
                  id,
                  type: "synthetic",
                  delivery: "steer",
                  payload: {
                    text: "",
                    metadata: id.startsWith("msg_worker")
                      ? { source: "subagent", childID: "ses_worker" }
                      : { source: "shell", shellID: "sh" },
                  },
                }
              : id.startsWith("msg_outcome")
                ? {
                    id,
                    type: "synthetic",
                    delivery: "queue",
                    payload: { text: "", metadata: { lazersMessageID: id } },
                  }
                : id.startsWith("msg_unnamed")
                  ? { id, type: "synthetic", delivery: "queue", payload: { text: "" } }
                  : { id, type: "user", delivery: "steer", payload: { text: "" } },
          ),
        cancel: async ({ inboxID }: { inboxID: string }) => {
          calls.push(`cancel ${inboxID}`)
          state.inbox = state.inbox.filter((id) => id !== inboxID)
        },
      },
    },
    debug: {
      location: {
        list: async () => state.loaded.map((directory) => ({ directory })),
        evict: async ({ location }: { location: { directory: string } }) => {
          calls.push(`evict ${location.directory}`)
          input.evict?.()
          state.loaded = state.loaded.filter((directory) => directory !== location.directory)
        },
      },
    },
    permission: {
      request: { list: scoped((input.permissions ?? []).map((sessionID) => ({ sessionID }))) },
    },
    form: { list: scoped((input.forms ?? []).map((sessionID) => ({ sessionID }))) },
    experimental: {
      job: {
        list: async ({ sessionID }: { sessionID: string }) => {
          state.order.push("jobs")
          return state.jobs
            .filter((job) => job.sessionID === sessionID)
            .map((job) => ({
              kind: job.childSessionID ? "subagent" : "shell",
              status: "running",
              time: { started: 60 },
              command: "bun test",
              description: "Look around",
              ...job,
            }))
        },
        cancel: async ({ id }: { id: string }) => {
          calls.push(`job ${id}`)
        },
      },
    },
    message: {
      list: async ({ type, limit }: { type?: string; limit?: number }) => ({
        data: [...(input.messages ?? [])]
          .reverse()
          .filter((message) => !type || (message as { type: string }).type === type)
          .slice(0, limit ?? 50),
        cursor: {},
      }),
    },
  }
  const effect = (method: string) => (value: Record<string, unknown>) => {
    calls.push(`${method} ${String(value.sessionID ?? value.id)}`)
    return Effect.succeed(undefined)
  }
  const created: Record<string, unknown>[] = []
  const ctx = {
    app: { version: "2.4.2" },
    location: {
      directory: f.project,
      project: { id: "prj", canonical: f.project, directory: f.project },
    },
    session: {
      get: ({ sessionID }: { sessionID: string }) => Effect.sync(() => info(String(sessionID))),
      create: (value: Record<string, unknown>) => {
        created.push(value)
        return Effect.succeed(undefined)
      },
      prompt: effect("prompt"),
      interrupt: effect("interrupt"),
      move: effect("move"),
    },
  }
  const runner = nativeHost(ctx as never, f.repository, {
    discover: async () => ({ url: "https://opencode.localhost" }) as never,
    make: () => client as unknown as NativeInboxClient,
    processID: () => 42,
  })
  return {
    f,
    calls,
    created,
    state,
    host: automataHost(
      ctx as never,
      runner,
      runner.messages,
      (ids) => new Set(ids.filter((id) => input.delegated?.includes(id))),
    ),
  }
}

test("every call uses the location that is live then, and none is read before one", async () => {
  const s = scripted()
  const live = { reads: 0, session: undefined as unknown }
  const ctx = {
    get session() {
      live.reads++
      return live.session
    },
  }
  const host = automataHost(ctx as never, { connected: async () => null as never }, {} as never)
  expect(live.reads).toBe(0)
  const seen: string[] = []
  for (const name of ["first", "second"]) {
    live.session = { interrupt: () => Effect.sync(() => seen.push(name)) }
    await host.interrupt("ses_run")
  }
  expect(seen).toEqual(["first", "second"])
  expect(s.calls).toEqual([])
})

test("create sends the exact model and effort, the folder and a parentless session", async () => {
  const { host, created } = scripted()
  await host.create({
    id: "ses_run",
    agent: "lazers-automata",
    model: { providerID: "anthropic", id: "opus", variant: "high" },
    directory: "/work",
    title: "LZ · Watch",
    metadata: { lazersAutomataRun: "run" },
  })
  expect(created[0]).toMatchObject({
    id: "ses_run",
    agent: "lazers-automata",
    model: { providerID: "anthropic", id: "opus", variant: "high" },
    location: { directory: "/work" },
    metadata: { lazersAutomataRun: "run" },
  })
  expect("parentID" in created[0]!).toBe(false)
  await host.create({ id: "ses_b", agent: "architect", directory: "/w", title: "t", metadata: {} })
  expect("model" in created[1]!).toBe(false)
})

describe("what holds a run open is its own", () => {
  const decide = async (input: Parameters<typeof scripted>[0]) =>
    decideRun(DONE, await scripted(input).host.observe("ses_run"))

  test("a finished run settles whatever else runs in the checkout", async () => {
    expect(await decide({})).toEqual({ to: "succeeded" })
    expect(
      await decide({
        jobs: [{ id: "sh_dev", sessionID: "ses_someone_else" }],
        active: ["ses_someone_else"],
        permissions: ["ses_someone_else"],
        forms: ["ses_someone_else"],
        children: { ses_someone_else: [{ id: "ses_their_child" }] },
      }),
    ).toEqual({ to: "succeeded" })
  })

  test("a session another LAZERS authority owns is none of it, nor is anything below it", async () => {
    const input = {
      delegated: ["ses_worker"],
      active: ["ses_worker", "ses_workers_child"],
      children: {
        ses_run: [{ id: "ses_worker", time: { created: 1, updated: 60, busy: 60 } }],
        ses_worker: [{ id: "ses_workers_child" }],
      },
      permissions: ["ses_worker"],
      forms: ["ses_workers_child"],
      // OpenCode also reports a worker to its native parent, through the ledger and the inbox.
      jobs: [
        {
          id: "ses_worker",
          sessionID: "ses_run",
          childSessionID: "ses_worker",
          status: "completed",
        },
        { id: "sh_worker", sessionID: "ses_worker" },
      ],
      inbox: ["msg_worker_report"],
    }
    expect(await decide(input)).toEqual({ to: "succeeded" })
    expect(await scripted(input).host.observe("ses_run")).toMatchObject({
      family: ["ses_run"],
      children: [],
      jobs: [],
      permissions: 0,
      forms: 0,
      pending: [{ id: "msg_worker_report", kind: "input" }],
    })
  })

  test("the family's jobs and subagents, at any depth, keep it running until delivered", async () => {
    const children = { ses_run: [{ id: "ses_a" }, { id: "ses_b" }], ses_b: [{ id: "ses_deep" }] }
    expect(await decide({ jobs: [{ id: "sh", sessionID: "ses_run" }] })).toEqual({
      to: "running",
      attention: "Work it started is running: bun test",
    })
    expect(
      await decide({ children, jobs: [{ id: "sh", sessionID: "ses_deep", status: "completed" }] }),
    ).toEqual({ to: "running", attention: "A result is being delivered to it" })
    expect(await decide({ children, active: ["ses_deep"] })).toMatchObject({ to: "running" })
    expect(await decide({ children, forms: ["ses_deep"] })).toMatchObject({ to: "waiting" })
    expect(await decide({ children, permissions: ["ses_b"] })).toMatchObject({ to: "waiting" })
    expect(await decide({ children })).toEqual({ to: "succeeded" })
  })

  test("a subagent a restart cut off holds it; one that ended between the reads does not", async () => {
    const cut = { created: 55, updated: 60, busy: 60 }
    const seen = (reread?: object) =>
      scripted({
        children: { ses_run: [{ id: "ses_child", time: cut }] },
        sessions: { ses_child: reread ?? { time: { created: at(55), busy: at(60) } } },
      }).host.observe("ses_run")
    expect(decideRun(DONE, await seen())).toMatchObject({ to: "running" })
    expect(await seen()).toMatchObject({ children: [{ id: "ses_child", executing: false }] })
    expect(decideRun(DONE, await seen(idle))).toEqual({ to: "succeeded" })
  })

  test("a held result wakes the session; the ledger is read before the facts it precedes", async () => {
    expect(await decide({ inbox: ["msg_notice"] })).toMatchObject({ to: "running", wake: true })
    const s = scripted()
    await s.host.observe("ses_run")
    expect(s.state.order).toEqual(["jobs", "active"])
  })

  test("a location that is not loaded is not read, so observing never boots one", async () => {
    const { host } = scripted({
      loaded: [],
      forms: ["ses_run"],
    })
    expect(await host.observe("ses_run")).toMatchObject({ forms: 0 })
  })
})

describe("reads that straddle a turn", () => {
  test("a turn that ends between the reads is read again as it ended", async () => {
    // before busy, then idle for the rest: the first round is mixed.
    const { host } = scripted({ run: [busy, idle] })
    expect(decideRun(DONE, await host.observe("ses_run"))).toEqual({ to: "succeeded" })
  })

  test("an active entry left behind by an ended turn is not a working one", async () => {
    const { host } = scripted({ active: ["ses_run"] })
    expect(decideRun(DONE, await host.observe("ses_run"))).toEqual({ to: "succeeded" })
  })

  test("a turn that began and is gone was interrupted, and may be resumed", async () => {
    const seen = await scripted({ run: [busy] }).host.observe("ses_run")
    expect(seen).toMatchObject({ busy: false, cutOff: true, outcome: "interrupted" })
  })
})

describe("stopping through the native session, inbox and job controls", () => {
  test("held input and jobs are named by what they are", async () => {
    const s = scripted({
      run: [busy],
      active: ["ses_run", "ses_child", "ses_other"],
      children: { ses_run: [{ id: "ses_child" }] },
      inbox: ["msg_run", "msg_person", "msg_notice", "msg_outcome", "msg_unnamed"],
      jobs: [
        { id: "sh_own", sessionID: "ses_child" },
        { id: "sh_other", sessionID: "ses_other" },
      ],
    })
    const seen = await s.host.observe("ses_run")
    if (!seen.found) throw new Error("missing")
    expect(seen).toMatchObject({
      busy: true,
      pending: [
        { id: "msg_run", kind: "input" },
        { id: "msg_person", kind: "input" },
        { id: "msg_notice", kind: "notice" },
        // A LAZERS outcome for an Architect is not a result of the session's own work.
        { id: "msg_outcome", kind: "input" },
        { id: "msg_unnamed", kind: "other" },
      ],
      children: [{ id: "ses_child", executing: true }],
      jobs: [{ id: "sh_own", running: true }],
    })
    await s.host.cancelInput("ses_run", "msg_run")
    await s.host.cancelJob("sh_own")
    await s.host.interrupt("ses_child")
    expect(s.calls).toEqual(["cancel msg_run", "job sh_own", "interrupt ses_child"])
  })
})

describe("retiring a folder's location", () => {
  const folder = (s: ReturnType<typeof scripted>) => `${s.f.root}/data/automata/a/r`
  test("returns what the host says, through the native adapter", async () => {
    const gone = scripted()
    expect(await gone.host.retire(folder(gone))).toBe("not-loaded")

    const loaded = scripted()
    loaded.state.loaded = [folder(loaded)]
    expect(await loaded.host.retire(folder(loaded))).toBe("evicted")

    const own = scripted()
    expect(await own.host.retire(own.f.project)).toBe("current-location")

    const working = scripted({ active: ["ses_there"] })
    working.state.loaded = [working.f.project]
    // The adapter's own location check aside, an active session in the folder refuses it.
    const refusing = automataHost(
      {} as never,
      {
        retireWorktreeLocation: async () => "active-session",
        connected: async () => null as never,
      },
      {} as never,
    )
    expect(await refusing.retire("/folder")).toBe("active-session")
    const absent = automataHost({} as never, { connected: async () => null as never }, {} as never)
    expect(await absent.retire("/folder")).toBe("unavailable")

    const failing = scripted({
      evict: () => {
        throw new Error("no route")
      },
    })
    failing.state.loaded = [folder(failing)]
    expect(await failing.host.retire(folder(failing))).toBe("unavailable")
  })
})

test("a turn's model, usage and text are read with or without closing text", async () => {
  const model = { providerID: "anthropic", id: "opus", variant: "high" }
  const usage = { inputTokens: 70, outputTokens: 8, cacheReadTokens: 5 }
  const tool = { type: "assistant", model, content: [{ type: "tool" }] }
  const said = { type: "assistant", model, content: [{ type: "text", text: "Found two." }] }
  const reply = (messages: unknown[]) => scripted({ messages }).host.reply("ses_run")
  const user = { type: "user" }
  expect(await reply([user, tool, { type: "idle" }])).toEqual({ text: "", model, ...usage })
  expect(await reply([user, said, tool, { type: "idle" }])).toMatchObject({ text: "Found two." })
  // A notice after the last step, such as a command's end, hides no facts.
  expect(await reply([user, said, { type: "idle" }, { type: "synthetic" }])).toEqual({
    text: "Found two.",
    model,
    ...usage,
  })
  expect(await reply([user])).toBeUndefined()
})

test("what continued a session after a stop is someone else's input, never the host's own", async () => {
  const run = { messageID: "msg_run", since: 100 }
  const after = (messages: unknown[]) => scripted({ messages }).host.continuedAt("ses_run", run)
  const message = (id: string, created: number, change: object) => ({
    id,
    time: { created },
    ...change,
  })
  const own = message("msg_run", 90, { type: "user" })
  const synthetic = (created: number, metadata: object) =>
    message("msg_s", created, { type: "synthetic", metadata })
  expect(await after([own])).toBeUndefined()
  expect(await after([own, synthetic(110, { notice: "restart" })])).toBeUndefined()
  expect(await after([own, synthetic(110, { source: "shell" })])).toBeUndefined()
  // What OpenCode writes inside a turn: a loaded instruction file, an output-limit continuation.
  expect(await after([own, synthetic(110, { instruction: { paths: ["/a"] } })])).toBeUndefined()
  expect(await after([own, message("msg_c", 110, { type: "synthetic" })])).toBeUndefined()
  // Before the stop it was part of the run.
  expect(await after([own, message("msg_steer", 95, { type: "user" })])).toBeUndefined()
  expect(
    await after([
      own,
      message("msg_first", 120, { type: "user" }),
      synthetic(125, { source: "shell" }),
      message("msg_second", 130, { type: "user" }),
    ]),
  ).toBe(120)
  // What LAZERS delivers to an Architect: an outcome, a review, a worker's report.
  expect(await after([own, synthetic(140, { lazersMessageID: "m" })])).toBe(140)
  expect(await after([own, synthetic(140, { lazersKind: "planning-review" })])).toBe(140)
  const s = scripted({
    messages: [own, synthetic(140, { source: "subagent", childID: "ses_worker" })],
    delegated: ["ses_worker"],
  })
  expect(await s.host.continuedAt("ses_run", run)).toBe(140)
  expect(await after([own, message("msg_skill", 150, { type: "skill" })])).toBe(150)
})

test("which input came after a stop is its identity, not its time", async () => {
  const messages = ["msg_run", "msg_before", "msg_held", "msg_after"].map((id, index) => ({
    id,
    type: "user",
    time: { created: index === 0 ? 90 : 100 },
  }))
  const stop = { messageID: "msg_run", since: 100 }
  // At the stop one had been taken and one was held; a message's time is when it was taken.
  const at = scripted({ messages: messages.slice(0, 2), inbox: ["msg_held", "msg_notice"] })
  const before = await at.host.inputs("ses_run", "msg_run")
  expect(before.sort()).toEqual(["msg_before", "msg_held", "msg_notice"])
  const { host } = scripted({ messages: messages.slice(0, 3) })
  expect(await host.continuedAt("ses_run", { ...stop, before })).toBeUndefined()
  const later = scripted({ messages })
  expect(await later.host.continuedAt("ses_run", { ...stop, before })).toBe(100)
  // A host that could not say leaves the time, where a tie is kept for the person.
  expect(await later.host.continuedAt("ses_run", stop)).toBe(100)
  expect(await later.host.continuedAt("ses_run", { ...stop, since: 101 })).toBeUndefined()
})

test("an input is taken when the conversation holds it; an unanswered lookup says neither", async () => {
  const { host } = scripted({ taken: ["msg_run"] })
  expect(await host.took("ses_run", "msg_run")).toBe(true)
  expect(await host.took("ses_run", "msg_other")).toBe(false)
  const { host: unreachable } = scripted({ lookupFails: true })
  await expect(unreachable.took("ses_run", "msg_run")).rejects.toThrow("unreachable")
})

test("a folder's sessions and locations are those in it or below, of any project", async () => {
  const folder = "/data/automata/a/r"
  const { host, calls } = scripted({
    inventory: [
      { id: "ses_below", directory: `${folder}/nested/repo`, updated: 300 },
      { id: "ses_elsewhere", directory: `${folder}-other`, updated: 250 },
      { id: "ses_in", directory: folder, updated: 200 },
      { id: "ses_older", directory: "/repo", updated: 90 },
      { id: "ses_unread", directory: folder, updated: 80 },
    ],
    loaded: [folder, `${folder}/nested/repo`, `${folder}-other`, "/repo"],
  })
  expect(await host.sessionsWithin(folder, 100)).toEqual(["ses_below", "ses_in"])
  // Reading ends at the first session that last changed before the folder was made.
  expect(calls.filter((call) => call.startsWith("page "))).toHaveLength(4)
  expect(await host.loadedWithin(folder)).toEqual([folder, `${folder}/nested/repo`])
})

test("failure reads the newest turn's own error, not an earlier turn's", async () => {
  const error = { type: "provider", message: "No credentials" }
  expect(
    await scripted({
      messages: [{ type: "user" }, { type: "idle", outcome: "failed", error }],
    }).host.failure("ses_run"),
  ).toBe("No credentials")
  expect(
    await scripted({
      messages: [{ type: "idle", error }, { type: "user" }, { type: "assistant" }],
    }).host.failure("ses_run"),
  ).toBeUndefined()
})

test("exact stop input binding follows native order after the wall clock moves backward", async () => {
  const { host } = scripted({
    messages: [
      { id: "msg_run", type: "user", time: { created: 90 } },
      { id: "msg_new_person", type: "user", time: { created: 99 } },
    ],
  })
  expect(await host.continuedAt("ses_run", { messageID: "msg_run", since: 100, before: [] })).toBe(
    99,
  )
})

test("Stop captures taken native result notices before any later ownership reclassification", async () => {
  const { host } = scripted({
    messages: [
      { id: "msg_run", type: "user", time: { created: 1 } },
      {
        id: "msg_native_result",
        type: "synthetic",
        time: { created: 2 },
        metadata: { source: "subagent", childID: "ses_child" },
      },
    ],
  })
  expect(await host.inputs("ses_run", "msg_run")).toContain("msg_native_result")
})
