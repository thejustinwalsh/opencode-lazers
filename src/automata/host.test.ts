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
    children?: Record<string, { id: string; directory?: string }[]>
    active?: string[]
    inbox?: string[]
    shells?: { id: string; sessionID?: string; status?: string; command?: string }[]
    permissions?: string[]
    forms?: string[]
    loaded?: string[]
    messages?: unknown[]
    evict?: () => void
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
    shells: input.shells ?? [],
    loaded: input.loaded ?? [f.project],
  }
  const info = (id: string) => ({
    id,
    projectID: "prj",
    agent: "lazers-automata",
    location: { directory: f.project },
    tokens: { input: 70, output: 8, reasoning: 0, cache: { read: 5, write: 0 } },
    ...(id === "ses_run" ? states[Math.min(reads.run++, states.length - 1)] : idle),
  })
  const scoped = (data: unknown[]) => async (value: { location: { directory: string } }) => ({
    location: value.location,
    data: value.location.directory === f.project ? data : [],
  })
  const client = {
    server: { info: async () => ({ pid: 42, version: "2.4.2" }) },
    session: {
      active: async () =>
        Object.fromEntries(state.active.map((id) => [id, { type: "running" }] as const)),
      list: async ({ parentID, cursor }: { parentID?: string; cursor?: string }) => {
        // One child per page: every page is read.
        const all = input.children?.[parentID ?? ""] ?? []
        const index = cursor ? Number(cursor) : 0
        return {
          data: all
            .slice(index, index + 1)
            .map(({ id, directory }) => ({ id, location: { directory: directory ?? f.project } })),
          cursor: index + 1 < all.length ? { next: String(index + 1) } : {},
        }
      },
      get: async ({ sessionID }: { sessionID: string }) => info(sessionID),
      inbox: {
        list: async () =>
          state.inbox.map((id) =>
            id.startsWith("msg_notice")
              ? {
                  id,
                  type: "synthetic",
                  delivery: "steer",
                  payload: { text: "", metadata: { source: "shell", shellID: "sh" } },
                }
              : id.startsWith("msg_outcome")
                ? { id, type: "synthetic", delivery: "queue", payload: { text: "", metadata: {} } }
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
    shell: {
      list: async (value: { location: { directory: string } }) =>
        scoped(
          state.shells.map((shell) => ({
            id: shell.id,
            status: shell.status ?? "running",
            command: shell.command ?? "bun dev",
            cwd: f.project,
            metadata: shell.sessionID ? { sessionID: shell.sessionID } : {},
            time: { started: 1 },
          })),
        )(value),
      remove: async ({ id }: { id: string }) => {
        calls.push(`shell ${id}`)
        state.shells = state.shells.filter((shell) => shell.id !== id)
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
  return { f, calls, created, state, host: automataHost(ctx as never, runner, runner.messages) }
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
        shells: [
          { id: "sh_dev", sessionID: "ses_someone_else" },
          { id: "sh_terminal" },
          { id: "sh_done", sessionID: "ses_run", status: "exited" },
        ],
        active: ["ses_someone_else"],
        permissions: ["ses_someone_else"],
        forms: ["ses_someone_else"],
        children: { ses_someone_else: [{ id: "ses_their_child" }] },
      }),
    ).toEqual({ to: "succeeded" })
  })

  test("a command or subagent of the run, at any depth, keeps it running and says so", async () => {
    const children = {
      ses_run: [{ id: "ses_a" }, { id: "ses_b" }],
      ses_b: [{ id: "ses_deep" }],
    }
    expect(
      await decide({ shells: [{ id: "sh", sessionID: "ses_run", command: "bun test" }] }),
    ).toEqual({ to: "running", attention: "A command it started is running: bun test" })
    expect(
      await decide({ children, shells: [{ id: "sh", sessionID: "ses_deep", command: "make" }] }),
    ).toEqual({ to: "running", attention: "A command it started is running: make" })
    expect(await decide({ children, active: ["ses_deep"] })).toMatchObject({ to: "running" })
    expect(await decide({ children, forms: ["ses_deep"] })).toMatchObject({ to: "waiting" })
    expect(await decide({ children, permissions: ["ses_b"] })).toMatchObject({ to: "waiting" })
    expect(await decide({ children })).toEqual({ to: "succeeded" })
  })

  test("a location that is not loaded is not read, so observing never boots one", async () => {
    const { host } = scripted({
      loaded: [],
      shells: [{ id: "sh", sessionID: "ses_run" }],
    })
    expect(await host.observe("ses_run")).toMatchObject({ shells: [] })
  })
})

describe("reads that straddle a turn", () => {
  test("a turn that ends between the reads is read again as it ended", async () => {
    // before busy, then idle for the rest: the first round is mixed.
    const { host } = scripted({ run: [busy, busy, idle] })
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

describe("stopping through the native session, inbox and shell controls", () => {
  test("held input, subagents and commands are each stopped; nothing else is touched", async () => {
    const s = scripted({
      run: [busy],
      active: ["ses_run", "ses_child", "ses_other"],
      children: { ses_run: [{ id: "ses_child" }] },
      inbox: ["msg_run", "msg_person", "msg_notice", "msg_outcome"],
      shells: [
        { id: "sh_own", sessionID: "ses_child" },
        { id: "sh_other", sessionID: "ses_other" },
      ],
    })
    const seen = await s.host.observe("ses_run")
    if (!seen.found) throw new Error("missing")
    expect(seen).toMatchObject({
      busy: true,
      pending: ["msg_run", "msg_person", "msg_notice", "msg_outcome"],
      // A LAZERS outcome for an Architect is not the host's own notice.
      notices: ["msg_notice"],
      children: ["ses_child"],
      shells: [{ id: "sh_own" }],
    })
    await s.host.cancelInput("ses_run", "msg_run")
    for (const child of seen.children) await s.host.interrupt(child)
    for (const shell of seen.shells) await s.host.stopShell(shell)
    expect(s.calls).toEqual(["cancel msg_run", "interrupt ses_child", "shell sh_own"])
    expect(s.state.inbox).toEqual(["msg_person", "msg_notice", "msg_outcome"])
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

test("who woke a session is read from its newest input", async () => {
  const newest = (messages: unknown[]) => scripted({ messages }).host.newestInput("ses_run")
  const user = { id: "msg_run", type: "user" }
  const restart = { id: "m", type: "synthetic", metadata: { notice: "restart" } }
  expect(await newest([user, restart, { type: "assistant" }])).toBe("host")
  expect(await newest([restart, user, { type: "idle" }])).toEqual({ messageID: "msg_run" })
  expect(await newest([])).toBeUndefined()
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
