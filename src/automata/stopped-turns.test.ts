import { afterEach, expect, test } from "bun:test"
import { DateTime, Effect } from "effect"
import { at, automataFixture } from "./automata.fixture.ts"
import { continuesStoppedRun } from "./stopped-turns.ts"

const open: { close(): void }[] = []
afterEach(() => {
  while (open.length) open.pop()!.close()
})
const NINE = at("2026-11-29T09:00:00Z")

/** A stopped run, its session's conversation, and the sessions below it. */
async function stopped(state: "stopping" | "cancelled") {
  const f = automataFixture()
  open.push(f)
  const id = await f.create()
  f.clock.now = NINE
  await f.engine.tick()
  if (state === "stopping") f.host.fail = { observe: "unreachable" }
  await f.operations.stop(f.runs(id)[0]!.id)
  const run = f.runs(id)[0]!
  expect(run.state).toBe(state)
  const message = (id: string, type: string, created: number, metadata?: object) => ({
    id,
    type,
    time: { created: DateTime.makeUnsafe(created) },
    metadata,
  })
  const own = message(run.message_id, "user", NINE - 5)
  const sessions: Record<string, { parentID?: string; created: number }> = {
    [run.session_id]: { created: NINE - 10 },
    ses_child: { parentID: run.session_id, created: NINE - 4 },
    ses_theirs: { parentID: run.session_id, created: NINE + 50 },
    ses_worker: { parentID: run.session_id, created: NINE - 4 },
    ses_below: { parentID: "ses_worker", created: NINE - 4 },
    ses_other: { created: NINE },
  }
  const conversations: Record<string, object[]> = {}
  const ctx = {
    session: {
      get: ({ sessionID }: { sessionID: string }) =>
        Effect.sync(() => ({
          id: sessionID,
          parentID: sessions[sessionID]!.parentID,
          time: { created: DateTime.makeUnsafe(sessions[sessionID]!.created) },
        })),
      context: ({ sessionID }: { sessionID: string }) =>
        Effect.succeed(conversations[sessionID] ?? []),
    },
  }
  f.repository.atomic((db) =>
    db
      .query(
        "INSERT INTO planning_runs(id,review_id,agent,attempt,session_id,state,started_at) VALUES('p','r','critic',1,'ses_worker','running',1)",
      )
      .run(),
  )
  return {
    message,
    holds: (session: string | undefined, conversation: object[], of = run.session_id) => {
      conversations[run.session_id] = [own]
      conversations[of] = of === run.session_id ? [own, ...conversation] : conversation
      return continuesStoppedRun(ctx as never, f.repository, session ?? run.session_id)
    },
    run,
  }
}

test("a stopping run's turn is ended until someone else takes the session", async () => {
  const s = await stopped("stopping")
  const restart = s.message("m1", "synthetic", NINE + 1, { notice: "restart" })
  expect(await s.holds(undefined, [])).toBe(true)
  expect(await s.holds(undefined, [restart])).toBe(true)
  expect(await s.holds(undefined, [restart, s.message("m2", "synthetic", NINE + 2)])).toBe(true)
  for (const taken of [
    s.message("m3", "user", NINE + 3),
    s.message("m3", "skill", NINE + 3),
    s.message("m3", "synthetic", NINE + 3, { lazersMessageID: "m3" }),
    s.message("m3", "synthetic", NINE + 3, { source: "subagent", childID: "ses_worker" }),
  ])
    expect(await s.holds(undefined, [restart, taken, restart])).toBe(false)
  // It may be in the summary.
  expect(await s.holds(undefined, [s.message("m4", "compaction", NINE + 4), restart])).toBe(false)
})

test("a cancelled run's session is anyone's; only what the host starts for that work is ended", async () => {
  const s = await stopped("cancelled")
  const restart = s.message("m1", "synthetic", NINE + 1, { notice: "restart" })
  expect(await s.holds(undefined, [restart])).toBe(true)
  expect(await s.holds(undefined, [s.message("m1", "synthetic", NINE, { source: "shell" })])).toBe(
    true,
  )
  // Another plugin's message starts a turn of its own.
  expect(await s.holds(undefined, [restart, s.message("m2", "synthetic", NINE + 2)])).toBe(false)
  expect(await s.holds(undefined, [s.message("m3", "user", NINE + 3), restart])).toBe(false)
})

test("a subagent is the run's unless another authority or a later turn started it", async () => {
  const s = await stopped("stopping")
  expect(await s.holds("ses_child", [s.message("c1", "user", NINE - 4)], "ses_child")).toBe(true)
  expect(await s.holds("ses_worker", [])).toBe(false)
  expect(await s.holds("ses_below", [])).toBe(false)
  expect(await s.holds("ses_other", [])).toBe(false)
  expect(await s.holds("ses_theirs", [s.message("m3", "user", NINE + 20)])).toBe(false)
  expect(await s.holds("ses_child", [s.message("m3", "user", NINE + 20)])).toBe(true)
  // A person writes to the subagent itself.
  expect(await s.holds("ses_child", [s.message("c2", "user", NINE + 4)], "ses_child")).toBe(false)
})
