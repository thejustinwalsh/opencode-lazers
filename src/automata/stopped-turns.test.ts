import { afterEach, expect, test } from "bun:test"
import { Effect, Exit } from "effect"
import { at, automataFixture } from "./automata.fixture.ts"
import { continuesStoppedRun, registerStoppedTurns } from "./stopped-turns.ts"

const open: { close(): void }[] = []
afterEach(() => {
  while (open.length) open.pop()!.close()
})
const NINE = at("2026-11-29T09:00:00Z")
type Message = {
  id: string
  type: string
  time: { created: number }
  metadata?: object
  content?: object[]
}
const message = (id: string, type: string, metadata?: object): Message => ({
  id,
  type,
  time: { created: NINE },
  ...(metadata ? { metadata } : {}),
})

async function stopped(state: "stopping" | "cancelled") {
  const f = automataFixture()
  open.push(f)
  const id = await f.create()
  f.clock.now = NINE
  await f.engine.tick()
  const observe = f.host.observe.bind(f.host)
  f.host.observe = async (sessionID) => {
    const seen = await observe(sessionID)
    return seen.found ? { ...seen, family: [...seen.family, "ses_child"] } : seen
  }
  if (state === "stopping") f.host.fail = { interrupt: "unreachable" }
  await f.operations.stop(f.runs(id)[0]!.id)
  const run = f.runs(id)[0]!
  expect(run.state).toBe(state)
  const own = message(run.message_id, "user")
  const sessions: Record<string, { parentID?: string }> = {
    [run.session_id]: {},
    ses_child: { parentID: run.session_id },
    ses_theirs: { parentID: run.session_id },
    ses_worker: { parentID: run.session_id },
    ses_below: { parentID: "ses_worker" },
    ses_other: {},
  }
  const history: Record<string, Message[]> = {
    [run.session_id]: [own],
    ses_child: [message("msg_assigned_child", "user")],
    ses_theirs: [message("msg_assigned_theirs", "user")],
  }
  const queries: object[] = []
  const messages = {
    message: {
      list: async (input: {
        sessionID: string
        type?: string
        order?: string
        cursor?: string
        limit?: number
      }) => {
        queries.push(input)
        // Two records per page force retained order across compaction and instruction windows.
        if (input.cursor && input.order) throw new Error("Cursor cannot be combined with order")
        const data = (history[input.sessionID] ?? []).filter(
          (m) => !input.type || m.type === input.type,
        )
        const order = input.cursor?.split(":")[0] ?? input.order ?? "asc"
        const rows = order === "desc" ? [...data].reverse() : data
        const from = input.cursor ? Number(input.cursor.split(":")[1]) : 0
        const count = Math.min(input.limit ?? 2, 2)
        return {
          data: rows.slice(from, from + count),
          cursor: from + count < rows.length ? { next: `${order}:${from + count}` } : {},
        }
      },
    },
  }
  const ctx = {
    session: {
      get: ({ sessionID }: { sessionID: string }) =>
        Effect.succeed({ id: sessionID, ...sessions[sessionID] }),
      context: () => Effect.die("Stop cannot infer input ownership from compacted context"),
    },
  }
  f.repository.atomic((db) =>
    db
      .query(
        "INSERT INTO planning_runs(id,review_id,agent,attempt,session_id,state,started_at) VALUES('p','r','critic',1,'ses_worker','running',1)",
      )
      .run(),
  )
  const holds = (sessionID = run.session_id) =>
    continuesStoppedRun(ctx as never, f.repository, sessionID, messages as never)
  return { f, run, own, history, ctx, messages, queries, holds }
}

test("a stopped run keeps its exact input through compaction, instructions and native continuation", async () => {
  for (const state of ["stopping", "cancelled"] as const) {
    const s = await stopped(state)
    s.history[s.run.session_id]!.push(
      message("msg_compaction", "compaction"),
      message("msg_instruction", "synthetic", { instruction: { paths: ["nested/AGENTS.md"] } }),
      {
        ...message("msg_length", "synthetic"),
        text: "Your last response hit the output token limit (stop reason: length). Do not apologize, recap, or repeat yourself. Break the remaining work into smaller pieces.",
      } as Message,
      message("msg_restart", "synthetic", { notice: "restart" }),
    )
    expect(await s.holds()).toBe(true)
    expect(s.queries.length).toBeGreaterThan(1)
  }
})

test("a cancelled run's original selected input stays stopped; a later distinct person is free", async () => {
  const s = await stopped("cancelled")
  expect(await s.holds()).toBe(true)
  s.history[s.run.session_id]!.push(message("msg_person", "user"))
  expect(await s.holds()).toBe(false)
})

test("retained later human and LAZERS inputs remain free even inside a compacted window", async () => {
  for (const input of [
    message("msg_person", "user"),
    message("msg_skill", "skill"),
    message("msg_outcome", "synthetic", { lazersMessageID: "outcome" }),
    message("msg_worker", "synthetic", { source: "subagent", childID: "ses_worker" }),
  ]) {
    const s = await stopped("stopping")
    s.history[s.run.session_id]!.push(
      input,
      message("msg_summary", "compaction"),
      message("msg_restart", "synthetic", { notice: "restart" }),
    )
    expect(await s.holds()).toBe(false)
  }
})

test("the native child's first assignment is own even when it is taken after root Stop", async () => {
  const s = await stopped("stopping")
  s.history.ses_child![0]!.time.created = NINE + 100
  expect(await s.holds("ses_child")).toBe(true)
  s.history.ses_child!.push(message("msg_child_person", "user"))
  expect(await s.holds("ses_child")).toBe(false)
  expect(await s.holds("ses_worker")).toBe(false)
  expect(await s.holds("ses_below")).toBe(false)
  expect(await s.holds("ses_other")).toBe(false)
})

test("native tool assignment binds new helpers to a later person's input without timestamps", async () => {
  const s = await stopped("stopping")
  const assignment = (child: string) => ({
    ...message(`msg_tool_${child}`, "assistant"),
    content: [
      {
        type: "tool",
        name: "subagent",
        state: { status: "running", metadata: { sessionID: child } },
      },
    ],
  })
  s.history[s.run.session_id]!.push(
    assignment("ses_child"),
    message("msg_person", "user"),
    assignment("ses_theirs"),
  )
  expect(await s.holds("ses_child")).toBe(true)
  expect(await s.holds("ses_theirs")).toBe(false)
})

test("a known stopped input cannot reach the model after its interrupt fails", async () => {
  const s = await stopped("stopping")
  let callback: ((input: { sessionID: string }) => Effect.Effect<void>) | undefined
  const ctx = {
    session: {
      ...s.ctx.session,
      hook: (_: string, hook: (input: { sessionID: string }) => Effect.Effect<void>) =>
        Effect.sync(() => {
          callback = hook
          return { dispose: Effect.void }
        }),
      interrupt: () => Effect.fail(new Error("Native stop refused")),
    },
  }
  await Effect.runPromise(
    Effect.scoped(registerStoppedTurns(ctx as never, s.f.repository, s.messages as never)),
  )
  let model = 0
  const result = await Effect.runPromiseExit(
    callback!({ sessionID: s.run.session_id }).pipe(
      Effect.andThen(
        Effect.sync(() => {
          model++
        }),
      ),
    ),
  )
  expect(Exit.isFailure(result)).toBe(true)
  expect(model).toBe(0)
})

test("an unrelated plugin's admitted input stays free after cancellation", async () => {
  const s = await stopped("cancelled")
  s.history[s.run.session_id]!.push(message("msg_external", "synthetic"))
  expect(await s.holds()).toBe(false)
})

test("an uncertain native lookup does not interrupt another controller's request", async () => {
  const s = await stopped("stopping")
  let callback: ((input: { sessionID: string }) => Effect.Effect<void>) | undefined
  let interrupted = false
  const ctx = {
    session: {
      ...s.ctx.session,
      hook: (_: string, hook: (input: { sessionID: string }) => Effect.Effect<void>) =>
        Effect.sync(() => {
          callback = hook
          return { dispose: Effect.void }
        }),
      interrupt: () =>
        Effect.sync(() => {
          interrupted = true
          return { interrupted: true }
        }),
    },
  }
  const messages = {
    message: {
      list: async () => {
        throw new Error("Native lookup unavailable")
      },
    },
  }
  await Effect.runPromise(
    Effect.scoped(registerStoppedTurns(ctx as never, s.f.repository, messages as never)),
  )
  let model = 0
  await Effect.runPromise(
    callback!({ sessionID: s.run.session_id }).pipe(
      Effect.andThen(
        Effect.sync(() => {
          model++
        }),
      ),
    ),
  )
  expect(interrupted).toBe(false)
  expect(model).toBe(1)
})

test("an unbound child created after Stop stays free, during stopping and after cancellation", async () => {
  for (const state of ["stopping", "cancelled"] as const) {
    const s = await stopped(state)
    expect(await s.holds("ses_theirs")).toBe(false)
    expect(await s.holds("ses_child")).toBe(true)
    s.history.ses_child!.push(message("msg_later_person", "user"))
    expect(await s.holds("ses_child")).toBe(false)
  }
})

test("a later native tool binding under the stopped run owns a helper outside the snapshot", async () => {
  const s = await stopped("stopping")
  expect(await s.holds("ses_theirs")).toBe(false)
  s.history[s.run.session_id]!.push({
    ...message("msg_tool_own", "assistant"),
    content: [
      {
        type: "tool",
        name: "subagent",
        state: { status: "completed", metadata: { sessionID: "ses_theirs" } },
      },
    ],
  })
  expect(await s.holds("ses_theirs")).toBe(true)
})

test("the Stop snapshot owns a child's current follow-up, while a later human id stays free", async () => {
  const s = await stopped("stopping")
  s.history.ses_child!.push(message("msg_second_assignment", "user"))
  s.f.repository.atomic((db) =>
    db.query("UPDATE automata_runs SET stopped_sessions=? WHERE id=?").run(
      JSON.stringify([
        { id: s.run.session_id, inputs: [s.run.message_id] },
        { id: "ses_child", inputs: ["msg_second_assignment"] },
      ]),
      s.run.id,
    ),
  )
  expect(await s.holds("ses_child")).toBe(true)
  s.history.ses_child!.push(message("msg_later_human", "user"))
  expect(await s.holds("ses_child")).toBe(false)
})
