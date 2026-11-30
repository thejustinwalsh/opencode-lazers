import { afterEach, expect, test } from "bun:test"
import { Effect } from "effect"
import { callerSession } from "../projects/read-access.ts"
import { at, automataFixture } from "./automata.fixture.ts"
import { admitAutomataCallers, isAutomataCaller } from "./callers.ts"

const open: { close(): void }[] = []
afterEach(() => {
  while (open.length) open.pop()!.close()
})

test("a run's own sessions act for its Automata's project; a claimed or unrelated one does not", async () => {
  const f = automataFixture()
  open.push(f)
  const id = await f.create({ location: { kind: "on-demand" } })
  f.clock.now = at("2026-11-29T09:00:00Z")
  await f.engine.tick()
  const run = f.runs(id)[0]!.session_id
  const sessions: Record<string, { parentID?: string; projectID: string; metadata?: object }> = {
    [run]: { projectID: "scratch" },
    ses_child: { projectID: "scratch", parentID: run },
    ses_grandchild: { projectID: "scratch", parentID: "ses_child" },
    ses_forged: {
      projectID: "scratch",
      metadata: { lazersAutomataProject: f.project, lazersAutomataRun: f.runs(id)[0]!.id },
    },
    ses_loop: { projectID: "scratch", parentID: "ses_loop" },
    ses_orphan: { projectID: "scratch", parentID: "ses_gone" },
    ses_local: { projectID: "prj" },
  }
  const ctx = {
    session: {
      get: ({ sessionID }: { sessionID: string }) =>
        sessions[sessionID]
          ? Effect.succeed({ id: sessionID, agent: "lazers-automata", ...sessions[sessionID] })
          : Effect.fail({ _tag: "SessionNotFoundError" as const }),
    },
  }
  const admitted = async (project: string) => {
    const found: string[] = []
    for (const sessionID of Object.keys(sessions))
      if (await callerSession(ctx as never, sessionID, project)) found.push(sessionID)
    return found
  }
  expect(await admitted("prj")).toEqual(["ses_local"])
  const leave = admitAutomataCallers("prj", (ids) => f.store.ownsSession(ids))
  open.push({ close: leave })
  expect(await admitted("prj")).toEqual([run, "ses_child", "ses_grandchild", "ses_local"])
  expect(await admitted("another")).toEqual([])
  // A core that replaced this one keeps its own answer when this one goes.
  const replacement = admitAutomataCallers("prj", (ids) => f.store.ownsSession(ids))
  open.push({ close: replacement })
  leave()
  expect(await admitted("prj")).toContain(run)
  replacement()
  expect(await admitted("prj")).toEqual(["ses_local"])
})

test("two clones that share an OpenCode project id each admit their own runs", () => {
  const leave = ["ses_a", "ses_b"].map((own) =>
    admitAutomataCallers("clones", (ids) => ids.includes(own)),
  )
  const admits = () => ["ses_a", "ses_b"].map((id) => isAutomataCaller("clones", [id]))
  expect(admits()).toEqual([true, true])
  leave[1]!()
  expect(admits()).toEqual([true, false])
  leave[0]!()
  expect(admits()).toEqual([false, false])
})
