import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { setPause } from "../projects/pause.ts"
import { at, automataFixture, START } from "./automata.fixture.ts"
import { decideRun } from "./engine.ts"
import { automataToolOperations } from "./tool.ts"

type Fixture = ReturnType<typeof automataFixture>
const open: Fixture[] = []
const fixture = () => {
  const made = automataFixture()
  open.push(made)
  return made
}
afterEach(() => {
  while (open.length) open.pop()!.close()
})

const HOUR = 60 * 60_000
const NINE = at("2026-11-29T09:00:00Z")

/** Run one due occurrence to the point its turn is working. */
async function dispatch(f: Fixture, id: string, now = NINE) {
  f.clock.now = now
  await f.engine.tick()
  return f.runs(id)[0]!
}

test("a due run starts its session on the configured model and settles with its report", async () => {
  const f = fixture()
  const model = { providerID: "anthropic", id: "opus", variant: "high" }
  const id = await f.create({ model })
  await f.engine.tick()
  expect(f.runs(id)).toEqual([])
  const run = await dispatch(f, id)
  expect(run).toMatchObject({ state: "running", trigger: "scheduled", due_at: NINE, missed: 0 })
  const session = f.host.sessions.get(run.session_id)!
  expect(session).toMatchObject({ agent: "lazers-automata", model, directory: f.project })
  expect(session.messages[0]!.text).toStartWith("Check for outdated dependencies.")
  f.clock.now += HOUR
  f.host.finish(run.session_id, "succeeded", "Nothing is outdated.")
  await f.engine.tick()
  expect(f.runs(id)[0]).toMatchObject({
    state: "succeeded",
    result: "Nothing is outdated.",
    model_json: JSON.stringify(model),
    tokens_in: 100,
    directory: f.project,
    started_at: NINE,
    ended_at: NINE + HOUR,
    error: null,
  })
  expect(f.store.get(id)!.next_due_at).toBe(NINE + 24 * HOUR)
})

test("an Architect run starts an Architect on the agent's own model", async () => {
  const f = fixture()
  const id = await f.create({ kind: "architect" })
  const run = await dispatch(f, id)
  const session = f.host.sessions.get(run.session_id)!
  expect(session.agent).toBe("architect")
  expect("model" in session).toBe(false)
})

describe("dispatching one occurrence once", () => {
  test("competing participants claim it once", async () => {
    const f = fixture()
    const id = await f.create()
    const other = f.open()
    f.clock.now = NINE
    await Promise.all([f.engine.tick(), other.engine.tick(), f.engine.tick()])
    expect(f.runs(id)).toHaveLength(1)
    expect(f.host.sessions.size).toBe(1)
    expect([...f.host.sessions.values()][0]!.messages).toHaveLength(1)
  })

  test("a repeated manual request is one run, and a live run refuses another", async () => {
    const f = fixture()
    const id = await f.create()
    const requestID = crypto.randomUUID()
    const first = f.operations.run({ id, requestID, input: "Only the API package." })
    expect(f.operations.run({ id, requestID })).toEqual(first)
    await f.engine.tick()
    expect(f.operations.run({ id, requestID: crypto.randomUUID() })).toMatchObject({
      ok: false,
      refusal: "BUSY",
    })
    const [run] = f.runs(id)
    expect(f.host.sessions.get(run!.session_id)!.messages[0]!.text).toContain(
      "Only the API package.",
    )
    expect(f.store.get(id)!.next_due_at).toBe(NINE)
  })

  test("a lost create or prompt response adopts what the host already has", async () => {
    const f = fixture()
    const id = await f.create()
    f.host.lose = { create: true, prompt: true }
    const run = await dispatch(f, id)
    expect(run.state).toBe("running")
    expect(f.host.sessions.get(run.session_id)!.messages).toHaveLength(1)
  })

  test("a restart mid-launch repeats the launch with the same ids", async () => {
    const f = fixture()
    const id = await f.create()
    f.clock.now = NINE
    f.host.fail = { prompt: "gone", observe: "host restarting" }
    await f.engine.tick()
    expect(f.runs(id)[0]).toMatchObject({ state: "launching", error: "host restarting" })
    f.host.fail = {}
    const restarted = f.open()
    await restarted.engine.tick()
    const [run, ...rest] = f.runs(id)
    expect(rest).toEqual([])
    expect(run).toMatchObject({ state: "running", error: null })
    expect(f.host.sessions.size).toBe(1)
  })
})

describe("missed and overlapping occurrences", () => {
  test("a restart across several due times runs once for the newest", async () => {
    const f = fixture()
    const id = await f.create()
    f.clock.now = at("2026-12-02T15:00:00Z")
    await f.open().engine.tick()
    const runs = f.runs(id)
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ due_at: at("2026-12-02T09:00:00Z"), missed: 3 })
    expect(f.host.sessions.get(runs[0]!.session_id)!.messages[0]!.text).toContain(
      "3 earlier occurrences did not run",
    )
    expect(f.store.get(id)!.next_due_at).toBe(at("2026-12-03T09:00:00Z"))
  })

  test("a run that outlasts later occurrences is one skipped row that counts them", async () => {
    const f = fixture()
    const id = await f.create({
      schedule: { kind: "interval", everyMinutes: 60, anchorAt: START },
    })
    const run = await dispatch(f, id, START + HOUR)
    for (const hours of [2, 3, 4]) {
      f.clock.now = START + hours * HOUR
      await f.engine.tick()
    }
    const runs = f.runs(id)
    expect(runs.map((row) => row.state)).toEqual(["skipped", "running"])
    expect(runs[0]).toMatchObject({ missed: 2, blocked_by: run.id, due_at: START + 4 * HOUR })
    expect(f.host.sessions.size).toBe(1)
    f.host.finish(run.session_id, "succeeded")
    await f.engine.tick()
    f.clock.now = START + 5 * HOUR
    await f.engine.tick()
    expect(f.runs(id).map((row) => row.state)).toEqual(["running", "skipped", "succeeded"])
  })

  test("pause stops new occurrences and resume counts from now", async () => {
    const f = fixture()
    const id = await f.create()
    f.operations.setState({ id, state: "paused" })
    f.clock.now = NINE + HOUR
    await f.engine.tick()
    expect(f.runs(id)).toEqual([])
    f.operations.setState({ id, state: "active" })
    await f.engine.tick()
    expect(f.runs(id)).toEqual([])
    expect(f.store.get(id)!.next_due_at).toBe(NINE + 24 * HOUR)
  })

  test("a dispatch pause leaves the occurrence due until it is lifted", async () => {
    const f = fixture()
    const id = await f.create()
    setPause(f.repository, { kind: "global" }, { paused: true, reason: "quiet", by: "owner" })
    await dispatch(f, id)
    expect(f.runs(id)).toEqual([])
    setPause(f.repository, { kind: "global" }, { paused: false, reason: "", by: "owner" })
    f.clock.now = NINE + HOUR
    await f.engine.tick()
    expect(f.runs(id)[0]).toMatchObject({ state: "running", due_at: NINE })
  })

  test("an edit keeps an occurrence that is due unless the schedule itself moved", async () => {
    const f = fixture()
    const id = await f.create()
    f.clock.now = NINE
    const { config } = await import("./automata.fixture.ts")
    await f.operations.save({ id, expectedRevision: 1, config: config({ prompt: "New prompt." }) })
    expect(f.store.get(id)!.next_due_at).toBe(NINE)
    const conflict = await f.operations.save({
      id,
      expectedRevision: 1,
      config: config({ prompt: "Other." }),
    })
    expect(conflict).toMatchObject({ ok: false, refusal: "CONFLICT" })
    await f.operations.save({
      id,
      expectedRevision: 2,
      config: config({ schedule: { kind: "daily", time: "10:00" } }),
    })
    expect(f.store.get(id)!.next_due_at).toBe(NINE + HOUR)
  })
})

describe("failure and recovery", () => {
  test("a failed turn records the host's error, keeps the schedule, and runs again by hand", async () => {
    const f = fixture()
    const id = await f.create()
    const run = await dispatch(f, id)
    f.host.finish(run.session_id, "failed")
    f.host.sessions.get(run.session_id)!.failure = "Model not found: anthropic/opus"
    await f.engine.tick()
    expect(f.runs(id)[0]).toMatchObject({
      state: "failed",
      error: "Model not found: anthropic/opus",
    })
    expect(f.store.get(id)).toMatchObject({ state: "active", next_due_at: NINE + 24 * HOUR })
    const retry = f.operations.run({ id, requestID: crypto.randomUUID(), retryOf: run.id })
    expect(retry.ok).toBe(true)
    await f.engine.tick()
    expect(f.runs(id)[0]).toMatchObject({ state: "running", trigger: "retry", retry_of: run.id })
    expect(f.runs(id)[0]!.session_id).not.toBe(run.session_id)
  })

  test("a session that cannot start fails with the reason", async () => {
    const f = fixture()
    const id = await f.create()
    f.host.fail = { create: "agent unavailable" }
    expect(await dispatch(f, id)).toMatchObject({
      state: "failed",
      error: "The session could not start: agent unavailable",
    })
  })

  test("a folder that is gone fails the run and names it", async () => {
    const f = fixture()
    const directory = join(f.root, "gone")
    const { config } = await import("./automata.fixture.ts")
    expect(
      await f.operations.save({
        id: crypto.randomUUID(),
        expectedRevision: 0,
        config: config({ location: { kind: "directory", directory } }),
      }),
    ).toMatchObject({ ok: false, refusal: "INVALID" })
    const id = await f.create()
    f.store.save({
      id,
      projectID: "prj",
      expectedRevision: 1,
      config: config({ location: { kind: "directory", directory } }),
      now: START,
    })
    const run = await dispatch(f, id)
    expect(run.state).toBe("failed")
    expect(run.error).toContain(directory)
    expect(f.host.sessions.size).toBe(0)
  })

  test("an interrupted turn is watched; continuing it settles the same run", async () => {
    const f = fixture()
    const id = await f.create()
    const run = await dispatch(f, id)
    f.host.finish(run.session_id, "interrupted")
    await f.engine.tick()
    expect(f.runs(id)[0]!.state).toBe("interrupted")
    const session = f.host.sessions.get(run.session_id)!
    session.busy = true
    session.busyAt = f.clock.now + 1
    delete session.outcome
    await f.engine.tick()
    expect(f.runs(id)[0]!.state).toBe("running")
    f.host.finish(run.session_id, "succeeded", "Finished after the restart.")
    await f.engine.tick()
    expect(f.runs(id)[0]).toMatchObject({
      state: "succeeded",
      result: "Finished after the restart.",
    })
  })

  test("the next occurrence ends an interrupted run instead of being blocked by it", async () => {
    const f = fixture()
    const id = await f.create()
    const run = await dispatch(f, id)
    f.host.finish(run.session_id, "interrupted")
    await f.engine.tick()
    f.clock.now = NINE + 24 * HOUR
    await f.engine.tick()
    expect(f.runs(id).map((row) => row.state)).toEqual(["running", "failed"])
  })

  test("a permission or question shows as waiting and goes on when answered", async () => {
    const f = fixture()
    const id = await f.create()
    const run = await dispatch(f, id)
    const session = f.host.sessions.get(run.session_id)!
    session.permissions = 1
    await f.engine.tick()
    expect(f.runs(id)[0]).toMatchObject({
      state: "waiting",
      attention: "Waiting for a permission",
    })
    session.permissions = 0
    await f.engine.tick()
    expect(f.runs(id)[0]).toMatchObject({ state: "running", attention: null })
  })

  test("a deleted session fails its run", async () => {
    const f = fixture()
    const id = await f.create()
    const run = await dispatch(f, id)
    f.host.sessions.delete(run.session_id)
    await f.engine.tick()
    expect(f.runs(id)[0]).toMatchObject({ state: "failed", error: "Its session was deleted." })
  })

  test("stop interrupts the session and frees the Automata", async () => {
    const f = fixture()
    const id = await f.create()
    const run = await dispatch(f, id)
    expect(await f.operations.stop(run.id)).toEqual({ ok: true })
    expect(f.host.calls).toContain(`interrupt ${run.session_id}`)
    expect(f.runs(id)[0]!.state).toBe("cancelled")
    expect(f.operations.run({ id, requestID: crypto.randomUUID() }).ok).toBe(true)
  })

  test("a stop that lands while the session is being created never prompts it", async () => {
    const f = fixture()
    const id = await f.create()
    const create = f.host.create.bind(f.host)
    f.host.create = async (input) => {
      await create(input)
      await f.operations.stop(f.runs(id)[0]!.id)
    }
    const run = await dispatch(f, id)
    expect(run.state).toBe("cancelled")
    expect(f.host.sessions.get(run.session_id)).toMatchObject({ messages: [], busy: false })
  })

  test("a stop that lands before the session exists creates none", async () => {
    const f = fixture()
    const id = await f.create({ location: { kind: "on-demand" } })
    f.clock.now = NINE
    const [run] = f.store.claimDue(NINE)
    await f.operations.stop(run!.id)
    await f.engine.tick()
    expect(f.runs(id)[0]!.state).toBe("cancelled")
    expect(f.host.sessions.size).toBe(0)
  })

  test("a stop that lands while the prompt is on its way interrupts the turn it started", async () => {
    const f = fixture()
    const id = await f.create()
    const prompt = f.host.prompt.bind(f.host)
    f.host.prompt = async (input) => {
      await f.operations.stop(f.runs(id)[0]!.id)
      await prompt(input)
    }
    const run = await dispatch(f, id)
    expect(run).toMatchObject({ state: "cancelled", error: null })
    expect(f.host.sessions.get(run.session_id)!.busy).toBe(false)
    expect(f.host.calls).toContain(`interrupt ${run.session_id}`)
  })

  test("a stop from another process during a launch is kept, and its turn interrupted", async () => {
    const f = fixture()
    const id = await f.create()
    const other = f.open()
    const prompt = f.host.prompt.bind(f.host)
    f.host.prompt = async (input) => {
      await other.operations.stop(f.runs(id)[0]!.id)
      await prompt(input)
    }
    const run = await dispatch(f, id)
    expect(run.state).toBe("cancelled")
    expect(f.host.sessions.get(run.session_id)!.busy).toBe(false)
  })

  test("a stop the host cannot answer is kept and finished after a restart", async () => {
    const f = fixture()
    const id = await f.create()
    const run = await dispatch(f, id)
    f.host.fail = { interrupt: "unreachable" }
    expect(await f.operations.stop(run.id)).toEqual({ ok: true })
    expect(f.runs(id)[0]).toMatchObject({ state: "stopping", error: "unreachable" })
    // The turn it interrupts cannot be reported as the run's result meanwhile.
    expect(f.operations.run({ id, requestID: crypto.randomUUID() })).toMatchObject({
      refusal: "BUSY",
    })
    f.host.fail = {}
    await f.open().engine.tick()
    expect(f.runs(id)[0]).toMatchObject({ state: "cancelled", error: null })
    expect(f.host.sessions.get(run.session_id)!.busy).toBe(false)
  })

  test("a stop that lands as the turn settles keeps one outcome and touches nothing after it", async () => {
    const f = fixture()
    const id = await f.create()
    const run = await dispatch(f, id)
    f.host.finish(run.session_id, "succeeded")
    const reply = f.host.reply.bind(f.host)
    let stopped = false
    f.host.reply = async (session) => {
      if (!stopped) {
        stopped = true
        await f.operations.stop(run.id)
      }
      return reply(session)
    }
    await f.engine.tick()
    // Stopped, with the model and usage the turn recorded.
    expect(f.runs(id)[0]).toMatchObject({ state: "cancelled", result: null, tokens_in: 100 })
    f.store.note(run.id, { error: "late" })
    expect(f.runs(id)[0]!.error).toBeNull()
  })

  test("a turn that succeeded without closing text is a success", async () => {
    const f = fixture()
    const id = await f.create({ kind: "architect" })
    const run = await dispatch(f, id)
    f.host.finish(run.session_id, "succeeded", "")
    await f.engine.tick()
    expect(f.runs(id)[0]).toMatchObject({ state: "succeeded", result: null })
  })

  test("more due Automata than one page are all dispatched in the same pass", async () => {
    const f = fixture()
    for (let i = 0; i < 230; i++) await f.create({ name: `Automata ${i}` })
    f.clock.now = NINE
    await f.engine.tick()
    expect(f.host.sessions.size).toBe(230)
  })

  test("a question shows as waiting for an answer", async () => {
    const f = fixture()
    const id = await f.create()
    const run = await dispatch(f, id)
    f.host.sessions.get(run.session_id)!.forms = 1
    await f.engine.tick()
    expect(f.runs(id)[0]).toMatchObject({ state: "waiting", attention: "Waiting for an answer" })
  })

  test("one run that cannot be read does not hold another", async () => {
    const f = fixture()
    const broken = await f.create({ name: "Broken" })
    const healthy = await f.create({ name: "Healthy" })
    const run = await dispatch(f, broken)
    const other = f.runs(healthy)[0]!
    const observe = f.host.observe.bind(f.host)
    f.host.observe = async (id) => {
      if (id === run.session_id) throw new Error("unreadable")
      return observe(id)
    }
    f.host.finish(other.session_id, "succeeded")
    await f.engine.tick()
    expect(f.runs(healthy)[0]!.state).toBe("succeeded")
    expect(f.runs(broken)[0]).toMatchObject({ state: "running", error: "unreadable" })
  })
})

test("a turn that began before the prompt, or work still in the background, never settles a run", () => {
  const run = (prompted_at: number) => ({ prompted_at, message_id: "msg_run" })
  const seen = {
    found: true as const,
    directory: "/w",
    family: ["ses_run"],
    cutOff: false,
    busy: false,
    busyAt: 50,
    idleAt: 60,
    outcome: "succeeded" as "succeeded" | "interrupted",
    pending: [],
    permissions: 0,
    forms: 0,
    children: [],
    jobs: [],
  }
  const job = { id: "sh", kind: "shell", title: "bun dev", startedAt: 55, running: true }
  const held = (id: string, kind: "input" | "notice") => ({ id, kind, createdAt: 55 })
  expect(decideRun(run(40), seen)).toEqual({ to: "succeeded" })
  expect(
    decideRun(run(40), {
      ...seen,
      children: [{ id: "ses_child", directory: "/w", createdAt: 51, executing: false }],
    }),
  ).toMatchObject({ to: "running" })
  expect(decideRun(run(40), { ...seen, jobs: [job] })).toEqual({
    to: "running",
    attention: "Work it started is running: bun dev",
  })
  // Ended, and its result not delivered yet.
  expect(decideRun(run(40), { ...seen, jobs: [{ ...job, running: false }] })).toMatchObject({
    to: "running",
  })
  // Delivered and not taken: a restart admits such a result without waking the session.
  expect(decideRun(run(40), { ...seen, pending: [held("msg_result", "notice")] })).toEqual({
    to: "running",
    attention: null,
    wake: true,
  })
  // Unless a person stopped the turn: theirs to continue.
  expect(
    decideRun(run(40), {
      ...seen,
      outcome: "interrupted",
      pending: [held("msg_result", "notice")],
    }),
  ).toEqual({ to: "interrupted" })
  expect(decideRun(run(55), { ...seen, pending: [held("msg_run", "input")] })).toEqual({
    to: "running",
    attention: null,
    wake: true,
  })
  // Input someone else left parked is not this run's work.
  expect(decideRun(run(40), { ...seen, pending: [held("msg_other", "input")] })).toEqual({
    to: "succeeded",
  })
  expect(decideRun(run(55), seen)).toMatchObject({ to: "failed" })
})

describe("prior runs and artifacts", () => {
  test("the next run receives the previous report and updates the artifact it kept", async () => {
    const f = fixture()
    const id = await f.create({ taskID: "task-1" })
    const tool = automataToolOperations(f.store, () => f.clock.now)
    const call = (input: Record<string, unknown>, session: string) =>
      tool({ limit: 20, ...input } as never, session)
    const first = await dispatch(f, id)
    expect(
      await call(
        { mode: "save-artifact", name: "report.md", content: "# One\n", expectedRevision: 0 },
        first.session_id,
      ),
    ).toEqual({ name: "report.md", revision: 1, changed: true })
    f.host.finish(first.session_id, "succeeded", "Two packages are outdated.")
    await f.engine.tick()

    const second = await dispatch(f, id, NINE + 24 * HOUR)
    const text = f.host.sessions.get(second.session_id)!.messages[0]!.text
    expect(text).toContain("Two packages are outdated.")
    expect(text).toContain("report.md (text/markdown, revision 1")
    expect(text).toContain("LZ-1 (task-1)")
    expect(
      await call({ mode: "read-artifact", name: "report.md" }, second.session_id),
    ).toMatchObject({ revision: 1, content: "# One\n", taskID: "task-1" })
    expect(
      await call(
        { mode: "save-artifact", name: "report.md", content: "# Lost\n", expectedRevision: 0 },
        second.session_id,
      ),
    ).toMatchObject({ refused: "REVISION_CONFLICT", revision: 1 })
    expect(
      await call(
        { mode: "save-artifact", name: "report.md", content: "# Two\n", expectedRevision: 1 },
        second.session_id,
      ),
    ).toEqual({ name: "report.md", revision: 2, changed: true })
    // A repeated save of the same text, such as after a lost response, is the same revision.
    expect(
      await call(
        { mode: "save-artifact", name: "report.md", content: "# Two\n", expectedRevision: 1 },
        second.session_id,
      ),
    ).toEqual({ name: "report.md", revision: 2, changed: false })
    expect(
      await call({ mode: "read-artifact", name: "report.md", revision: 1 }, second.session_id),
    ).toMatchObject({ content: "# One\n" })
    const history = await call({ mode: "runs", limit: 1 }, second.session_id)
    expect(history).toMatchObject({ runs: [{ id: second.id }], next: second.seq })
    expect(await call({ mode: "runs", before: second.seq }, second.session_id)).toMatchObject({
      runs: [{ id: first.id, result: "Two packages are outdated." }],
    })
    expect(await call({ mode: "list" }, "ses_project")).toMatchObject({
      workflows: [{ id }],
    })
    expect(
      await call(
        { mode: "read-artifact", automataID: id, name: "report.md", revision: 1 },
        "ses_project",
      ),
    ).toMatchObject({ content: "# One\n" })
    expect(
      await call(
        { mode: "save-artifact", automataID: id, name: "report.md", content: "x" },
        "ses_project",
      ),
    ).toMatchObject({ refused: "NOT_AN_AUTOMATA_SESSION" })
  })

  test("a file outside the run's folder is refused", async () => {
    const f = fixture()
    const id = await f.create()
    const run = await dispatch(f, id)
    writeFileSync(join(f.root, "secret.txt"), "secret")
    const tool = automataToolOperations(f.store)
    await expect(
      tool(
        { mode: "save-artifact", limit: 20, name: "x.txt", path: "../secret.txt" },
        run.session_id,
      ),
    ).rejects.toThrow("outside this run's folder")
  })
})

describe("on-demand folders", () => {
  test("a run owns a new folder, which is removed once its files are kept", async () => {
    const f = fixture()
    const id = await f.create({ location: { kind: "on-demand" } })
    const run = await dispatch(f, id)
    const directory = f.store.location(run.id)!.directory
    expect(f.host.sessions.get(run.session_id)!.directory).toBe(directory)
    expect(existsSync(directory)).toBe(true)
    writeFileSync(join(directory, "chart.svg"), "<svg/>")
    const saved = await automataToolOperations(f.store)(
      { mode: "save-artifact", limit: 20, name: "chart.svg", path: "chart.svg" },
      run.session_id,
    )
    expect(saved).toMatchObject({ revision: 1 })
    f.host.finish(run.session_id, "succeeded")
    await f.engine.tick()
    expect(f.store.location(run.id)).toMatchObject({ state: "removed" })
    expect(existsSync(directory)).toBe(false)
    expect(f.host.sessions.get(run.session_id)!.directory).toBe(f.project)
    const artifact = f.store.artifact(id, "chart.svg")!
    expect(
      [...f.store.artifactContent(artifact.id, 1)].map((piece) => String.fromCharCode(...piece)),
    ).toEqual(["<svg/>"])
    expect(f.runs(id)[0]).toMatchObject({ state: "succeeded", directory })
  })

  test("unsaved files keep the folder until they are discarded", async () => {
    const f = fixture()
    const id = await f.create({ location: { kind: "on-demand" } })
    const run = await dispatch(f, id)
    const directory = f.store.location(run.id)!.directory
    writeFileSync(join(directory, "notes.txt"), "unsaved")
    f.host.finish(run.session_id, "failed")
    await f.engine.tick()
    expect(f.store.location(run.id)).toMatchObject({
      state: "retained",
      reason: "notes.txt is not saved as an artifact.",
    })
    expect(existsSync(join(directory, "notes.txt"))).toBe(true)
    expect(await f.operations.discardLocation(run.id)).toEqual({ ok: true })
    expect(existsSync(directory)).toBe(false)
    expect(f.store.location(run.id)).toMatchObject({ state: "removed", reason: null })
  })

  test("a folder in use is left, and cleanup resumes after a restart", async () => {
    const f = fixture()
    const id = await f.create({ location: { kind: "on-demand" } })
    const run = await dispatch(f, id)
    const directory = f.store.location(run.id)!.directory
    expect(await f.operations.discardLocation(run.id)).toMatchObject({ ok: false, refusal: "BUSY" })
    await f.operations.stop(run.id)
    f.host.sessions.get(run.session_id)!.background = 1
    await f.engine.tick()
    expect(existsSync(directory)).toBe(true)
    f.host.sessions.get(run.session_id)!.background = 0
    await f.open().engine.tick()
    expect(existsSync(directory)).toBe(false)
    expect(f.store.location(run.id)!.state).toBe("removed")
  })

  test("an Architect's own folder is scratch space; its session plans in the project", async () => {
    const f = fixture()
    const id = await f.create({ kind: "architect", location: { kind: "on-demand" } })
    const run = await dispatch(f, id)
    const session = f.host.sessions.get(run.session_id)!
    const scratch = f.store.location(run.id)!.directory
    expect(session).toMatchObject({ agent: "architect", directory: f.project })
    expect(run.directory).toBe(f.project)
    expect(existsSync(scratch)).toBe(true)
    expect(session.messages[0]!.text).toContain(`Scratch folder: ${scratch}`)
    f.host.finish(run.session_id, "succeeded", "Researched.")
    await f.engine.tick()
    expect(f.runs(id)[0]).toMatchObject({ state: "succeeded", result: "Researched." })
    expect(existsSync(scratch)).toBe(false)
    expect(f.host.calls.some((call) => call.startsWith("move"))).toBe(false)
  })

  test("the sessions leave before the folder goes; a failed move keeps both and is retried", async () => {
    const f = fixture()
    const id = await f.create({ location: { kind: "on-demand" } })
    const run = await dispatch(f, id)
    const directory = f.store.location(run.id)!.directory
    const session = f.host.sessions.get(run.session_id)!
    // A subagent's session is placed in its parent's folder.
    f.host.sessions.set("ses_child", { ...session, busy: false, messages: [] })
    f.host.finish(run.session_id, "succeeded")
    f.host.fail = { move: "destination unavailable" }
    await f.engine.tick()
    expect(f.runs(id)[0]!.state).toBe("succeeded")
    expect(existsSync(directory)).toBe(true)
    expect(session.directory).toBe(directory)
    expect(f.store.location(run.id)!.state).toBe("active")

    f.host.fail = {}
    f.host.deferMoves = true
    await f.engine.tick()
    expect(existsSync(directory)).toBe(true)
    f.host.settleMoves()
    f.host.fail = { retire: "busy location" }
    await f.engine.tick()
    expect(existsSync(directory)).toBe(true)
    expect(session.directory).toBe(f.project)
    f.host.fail = {}
    await f.engine.tick()
    expect(existsSync(directory)).toBe(false)
    expect(f.host.sessions.get("ses_child")!.directory).toBe(f.project)
    const order = f.host.calls.filter((call) => /^(move|retire)/.test(call))
    expect(order.at(-1)).toBe(`retire ${directory}`)
    expect(order.findIndex((call) => call.startsWith("retire"))).toBeGreaterThan(
      order.findLastIndex((call) => call.startsWith("move")),
    )
    expect(f.store.location(run.id)!.state).toBe("removed")
  })

  test("a file written while the session leaves is kept", async () => {
    const f = fixture()
    const id = await f.create({ location: { kind: "on-demand" } })
    const run = await dispatch(f, id)
    const directory = f.store.location(run.id)!.directory
    f.host.finish(run.session_id, "succeeded")
    const move = f.host.move.bind(f.host)
    f.host.move = async (session, target) => {
      writeFileSync(join(directory, "late.txt"), "late")
      await move(session, target)
    }
    await f.engine.tick()
    expect(f.store.location(run.id)).toMatchObject({
      state: "retained",
      reason: "late.txt is not saved as an artifact.",
    })
  })

  for (const retirement of ["active-session", "current-location", "unavailable"] as const)
    test(`a location OpenCode reports ${retirement} keeps its folder until it lets go`, async () => {
      const f = fixture()
      const id = await f.create({ location: { kind: "on-demand" } })
      const run = await dispatch(f, id)
      const directory = f.store.location(run.id)!.directory
      f.host.retirement = retirement
      f.host.finish(run.session_id, "succeeded")
      await f.engine.tick()
      expect(existsSync(directory)).toBe(true)
      expect(f.store.location(run.id)).toMatchObject({ state: "active" })
      expect(f.store.location(run.id)!.reason).not.toBeNull()
      expect(f.runs(id)[0]!.state).toBe("succeeded")
      f.host.retirement = "not-loaded"
      await f.engine.tick()
      expect(existsSync(directory)).toBe(false)
      expect(f.store.location(run.id)).toMatchObject({ state: "removed", reason: null })
    })

  test("a requested delete outlives a deferred move and a restart", async () => {
    const f = fixture()
    const id = await f.create({ location: { kind: "on-demand" } })
    const run = await dispatch(f, id)
    const directory = f.store.location(run.id)!.directory
    writeFileSync(join(directory, "x.txt"), "x")
    f.host.finish(run.session_id, "succeeded")
    await f.engine.tick()
    expect(f.store.location(run.id)!.state).toBe("retained")
    f.host.deferMoves = true
    expect(await f.operations.discardLocation(run.id)).toEqual({ ok: true })
    expect(f.store.location(run.id)).toMatchObject({
      state: "discarding",
      reason: "Its session is moving to the project.",
    })
    expect(existsSync(directory)).toBe(true)
    f.host.settleMoves()
    await f.open().engine.tick()
    expect(existsSync(directory)).toBe(false)
    expect(f.store.location(run.id)!.state).toBe("removed")
  })

  test("a move that keeps failing is named on the folder and never touches the finished run", async () => {
    const f = fixture()
    const id = await f.create({ location: { kind: "on-demand" } })
    const run = await dispatch(f, id)
    f.host.fail = { move: "destination unavailable" }
    f.host.finish(run.session_id, "succeeded")
    await f.engine.tick()
    await f.engine.tick()
    expect(f.store.location(run.id)!.reason).toBe(
      "Cleanup failed and is tried again: destination unavailable",
    )
    expect(f.runs(id)[0]).toMatchObject({ state: "succeeded", error: null })
  })

  test("many unsaved files are counted on the run and listed on demand", async () => {
    const f = fixture()
    const id = await f.create({ location: { kind: "on-demand" } })
    const run = await dispatch(f, id)
    const directory = f.store.location(run.id)!.directory
    for (let i = 0; i < 1500; i++) writeFileSync(join(directory, `file-${i}.txt`), String(i))
    f.host.finish(run.session_id, "succeeded")
    await f.engine.tick()
    expect(f.store.location(run.id)!.reason).toBe("1500 files are not saved as artifacts.")
    const listed = () =>
      f.repository.read(
        (db) =>
          db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM automata_location_files").get()!.n,
      )
    expect(listed()).toBe(1500)
    await f.operations.discardLocation(run.id)
    expect(listed()).toBe(0)
  })
})

describe("stopping a run's own work", () => {
  test("an idle run with a working subagent stays stopping until the subagent ends", async () => {
    const f = fixture()
    const id = await f.create()
    const run = await dispatch(f, id)
    f.host.finish(run.session_id, "succeeded")
    const session = f.host.sessions.get(run.session_id)!
    session.background = 1
    await f.engine.tick()
    expect(f.runs(id)[0]).toMatchObject({
      state: "running",
      attention: "Its subagents are working",
    })
    await f.operations.stop(run.id)
    expect(f.runs(id)[0]!.state).toBe("stopping")
    expect(f.host.calls).toContain("interrupt ses_child_0")
    session.background = 0
    await f.engine.tick()
    expect(f.runs(id)[0]!.state).toBe("cancelled")
  })

  const job = (id: string, change = {}) => ({
    id,
    kind: "shell",
    title: "sleep 300",
    startedAt: START,
    running: true,
    ...change,
  })

  test("a busy run stops its subagents and jobs with its turn", async () => {
    const f = fixture()
    const id = await f.create()
    const run = await dispatch(f, id)
    const session = f.host.sessions.get(run.session_id)!
    session.background = 1
    session.jobs = [job("sh_own")]
    const interrupt = f.host.interrupt.bind(f.host)
    f.host.interrupt = async (target) => {
      if (target.startsWith("ses_child")) session.background = 0
      await interrupt(target)
    }
    await f.operations.stop(run.id)
    expect(f.runs(id)[0]!.state).toBe("cancelled")
    expect(session).toMatchObject({ busy: false, background: 0, jobs: [] })
    expect(f.host.calls).toContain("job sh_own")
  })

  test("an ended job holds the stop until its result arrived and is withdrawn", async () => {
    const f = fixture()
    const id = await f.create({ location: { kind: "on-demand" } })
    const run = await dispatch(f, id)
    const session = f.host.sessions.get(run.session_id)!
    session.jobs = [job("sh", { running: false })]
    await f.operations.stop(run.id)
    expect(f.runs(id)[0]!.state).toBe("stopping")
    expect(f.host.calls).not.toContain("job sh")
    Object.assign(session, { jobs: [], notices: ["msg_result"] })
    await f.engine.tick()
    expect(session.notices).toEqual([])
    expect(f.runs(id)[0]!.state).toBe("cancelled")
    await f.engine.tick()
    expect(f.store.location(run.id)!.state).toBe("removed")
  })

  test("a person's message after the stop, and what it started, are left to run", async () => {
    const f = fixture()
    const id = await f.create()
    const run = await dispatch(f, id)
    f.host.finish(run.session_id, "succeeded")
    const session = f.host.sessions.get(run.session_id)!
    session.background = 1
    await f.operations.stop(run.id)
    expect(f.runs(id)[0]).toMatchObject({ state: "stopping", stopped_at: NINE })
    Object.assign(session, {
      busy: true,
      continuedBy: "msg_person",
      continuedAt: NINE + 10,
      jobs: [job("sh_theirs", { startedAt: NINE + 20 })],
    })
    f.host.calls.length = 0
    await f.engine.tick()
    expect(f.host.calls).not.toContain(`interrupt ${run.session_id}`)
    expect(f.host.calls).not.toContain("job sh_theirs")
    // The run's own subagent is still asked to end, and ends the stop.
    expect(f.host.calls).toContain("interrupt ses_child_0")
    session.background = 0
    await f.engine.tick()
    expect(f.runs(id)[0]!.state).toBe("cancelled")
    expect(session.busy).toBe(true)
  })

  test("a person's message the interrupt left held is run; one from before the stop is not", async () => {
    for (const [createdAt, taken, expected] of [
      // In the stop's own millisecond: only which input the session had then tells them apart.
      [NINE, true, "prompt"],
      [NINE, false, "interrupt"],
      [NINE, true, undefined],
      [NINE + 10, true, "prompt"],
    ] as const) {
      const f = fixture()
      const id = await f.create()
      const run = await dispatch(f, id)
      if (!expected) f.host.inputs = async () => ["msg_person"]
      const observe = f.host.observe.bind(f.host)
      let held = false
      f.host.observe = async (target) => {
        const seen = await observe(target)
        return seen.found && held
          ? { ...seen, pending: [{ id: "msg_person", kind: "input", createdAt }] }
          : seen
      }
      const interrupts: (boolean | undefined)[] = []
      const interrupt = f.host.interrupt.bind(f.host)
      // It lands after the stop read the session and before the turn is gone.
      f.host.interrupt = async (target: string, resume?: boolean) => {
        held = true
        interrupts.push(resume)
        await interrupt(target)
      }
      f.host.took = async () => taken
      f.host.calls.length = 0
      await f.operations.stop(run.id)
      expect(f.runs(id)[0]!.state).toBe("cancelled")
      expect(f.host.calls).not.toContain("cancel msg_person")
      expect(f.host.calls.includes(`prompt ${run.message_id}`)).toBe(expected === "prompt")
      expect(interrupts).toEqual(expected === "interrupt" ? [undefined, true] : [undefined])
    }
  })

  test("a message the session had not taken is withdrawn, and the folder is then free", async () => {
    const f = fixture()
    const id = await f.create({ location: { kind: "on-demand" } })
    // OpenCode's order: admitted to the inbox, interrupted before its turn takes it.
    const run = await dispatch(f, id)
    const session = f.host.sessions.get(run.session_id)!
    f.host.interrupt = async () => {
      session.busy = false
      session.outcome = "interrupted"
      session.pendingInput = true
    }
    await f.operations.stop(run.id)
    expect(f.host.calls).toContain(`cancel ${run.message_id}`)
    expect(session.pendingInput).toBe(false)
    expect(f.runs(id)[0]!.state).toBe("cancelled")
    await f.engine.tick()
    expect(f.store.location(run.id)!.state).toBe("removed")
  })

  test("a message the host will not withdraw keeps the stop open and says why", async () => {
    const f = fixture()
    const id = await f.create()
    const run = await dispatch(f, id)
    const session = f.host.sessions.get(run.session_id)!
    session.busy = false
    session.pendingInput = true
    const cancel = f.host.cancelInput.bind(f.host)
    f.host.cancelInput = async () => {
      throw new Error("inbox unavailable")
    }
    await f.operations.stop(run.id)
    expect(f.runs(id)[0]).toMatchObject({ state: "stopping", error: "inbox unavailable" })
    f.host.cancelInput = cancel
    await f.engine.tick()
    expect(f.runs(id)[0]!.state).toBe("cancelled")
  })

  test("a stopped turn a restart cut off is released before the run is cancelled", async () => {
    const f = fixture()
    const id = await f.create()
    const run = await dispatch(f, id)
    const session = f.host.sessions.get(run.session_id)!
    Object.assign(session, { busy: false, cutOff: true, outcome: "interrupted" })
    f.host.calls.length = 0
    f.host.fail = { prompt: "host restarting" }
    await f.operations.stop(run.id)
    // The claim is OpenCode's to release: until it is, another process finds the stop open.
    expect(f.runs(id)[0]).toMatchObject({ state: "stopping", error: "host restarting" })
    f.host.fail = {}
    const restarted = f.open()
    await restarted.engine.tick()
    expect(session.cutOff).toBe(false)
    expect(f.runs(id)[0]!.state).toBe("cancelled")
    // Taken input is repeated, which wakes the session alone: nothing is moved or prompted anew.
    expect(f.host.calls.filter((call) => /^(move|prompt)/.test(call))).toEqual([
      `prompt ${run.message_id}`,
      `prompt ${run.message_id}`,
    ])
    expect(session.messages).toHaveLength(1)
  })

  test("a stop whose host cannot say what input there was is stored all the same", async () => {
    const f = fixture()
    const id = await f.create()
    const run = await dispatch(f, id)
    f.host.inputs = async () => {
      throw new Error("unreachable")
    }
    f.host.fail = { observe: "unreachable" }
    await f.operations.stop(run.id)
    expect(f.runs(id)[0]).toMatchObject({ state: "stopping", stopped_inputs: null })
    f.host.fail = {}
    await f.engine.tick()
    expect(f.runs(id)[0]!.state).toBe("cancelled")
  })

  test("untaken input of a cut-off turn is withdrawn, then its session moved in place", async () => {
    const f = fixture()
    const id = await f.create()
    const run = await dispatch(f, id)
    const session = f.host.sessions.get(run.session_id)!
    Object.assign(session, {
      busy: false,
      cutOff: true,
      outcome: "interrupted",
      pendingInput: true,
      messages: [{ id: run.message_id, text: "" }],
    })
    f.host.took = async () => false
    f.host.calls.length = 0
    await f.operations.stop(run.id)
    expect(f.host.calls.filter((call) => /^(cancel|move|prompt)/.test(call))).toEqual([
      `cancel ${run.message_id}`,
      `move ${run.session_id}`,
    ])
    expect(session.directory).toBe(f.project)
    expect(f.runs(id)[0]!.state).toBe("cancelled")
  })
})

describe("folders below a run's own", () => {
  test("a working session or a loaded location in one keeps the folder", async () => {
    const f = fixture()
    const id = await f.create({ location: { kind: "on-demand" } })
    const run = await dispatch(f, id)
    const directory = f.store.location(run.id)!.directory
    const nested = join(directory, "clone")
    mkdirSync(nested)
    f.host.sessions.set("ses_nested", {
      ...f.host.sessions.get(run.session_id)!,
      directory: nested,
      busy: true,
      messages: [],
    })
    f.host.finish(run.session_id, "succeeded")
    await f.engine.tick()
    expect(existsSync(directory)).toBe(true)
    f.host.finish("ses_nested", "succeeded")
    f.host.loaded.set(nested, "active-session")
    await f.engine.tick()
    expect(existsSync(directory)).toBe(true)
    expect(f.host.sessions.get("ses_nested")!.directory).toBe(f.project)
    f.host.loaded.set(nested, "evicted")
    await f.engine.tick()
    expect(existsSync(directory)).toBe(false)
  })
})

describe("an interrupted run and the next occurrence", () => {
  test("one a person continued keeps its place; the due occurrence is skipped", async () => {
    const f = fixture()
    const id = await f.create()
    const run = await dispatch(f, id)
    f.host.finish(run.session_id, "interrupted")
    await f.engine.tick()
    const session = f.host.sessions.get(run.session_id)!
    Object.assign(session, { busy: true, busyAt: f.clock.now + 1 })
    delete session.outcome
    f.clock.now = NINE + 24 * HOUR
    await f.engine.tick()
    expect(f.runs(id).map((row) => row.state)).toEqual(["skipped", "running"])
    f.host.finish(run.session_id, "succeeded", "Finished by hand.")
    await f.engine.tick()
    expect(f.runs(id)[1]).toMatchObject({ state: "succeeded", result: "Finished by hand." })
  })

  test("a run started by hand reads the interrupted one as it is now", async () => {
    const f = fixture()
    const id = await f.create()
    const run = await dispatch(f, id)
    f.host.finish(run.session_id, "interrupted")
    await f.engine.tick()
    expect(f.runs(id)[0]).toMatchObject({ state: "interrupted", tokens_in: 100 })
    f.host.finish(run.session_id, "succeeded", "Continued and done.")
    f.operations.run({ id, requestID: crypto.randomUUID() })
    await f.engine.tick()
    expect(f.runs(id).map((row) => row.state)).toEqual(["running", "succeeded"])
  })

  test("one the host cannot answer for leaves the new run queued for the next pass", async () => {
    const f = fixture()
    const id = await f.create()
    const run = await dispatch(f, id)
    f.host.finish(run.session_id, "interrupted")
    await f.engine.tick()
    f.host.fail = { observe: "unreachable" }
    f.clock.now = NINE + 24 * HOUR
    await f.engine.tick()
    expect(f.runs(id).map((row) => row.state)).toEqual(["queued", "interrupted"])
    f.host.fail = {}
    await f.engine.tick()
    expect(f.runs(id).map((row) => row.state)).toEqual(["running", "failed"])
  })
})

test("an archived Automata runs nothing until it is restored", async () => {
  const f = fixture()
  const id = await f.create()
  f.operations.setState({ id, state: "archived" })
  expect(f.operations.run({ id, requestID: crypto.randomUUID() })).toMatchObject({
    ok: false,
    refusal: "INVALID",
  })
  f.operations.setState({ id, state: "paused" })
  expect(f.operations.run({ id, requestID: crypto.randomUUID() }).ok).toBe(true)
})

describe("files a run names", () => {
  const call = (f: Fixture, session: string, input: Record<string, unknown>) =>
    automataToolOperations(
      f.store,
      () => f.clock.now,
      (id) => f.host.directoryOf(id),
    )({ limit: 20, ...input } as never, session)

  test("a link out of the folder is refused for reading and writing; one inside is followed", async () => {
    const f = fixture()
    const id = await f.create()
    const run = await dispatch(f, id)
    const outside = join(f.root, "outside.txt")
    writeFileSync(outside, "keep")
    writeFileSync(join(f.project, "real.txt"), "old")
    symlinkSync(outside, join(f.project, "escape.txt"))
    symlinkSync(join(f.project, "real.txt"), join(f.project, "inner.txt"))
    symlinkSync(join(f.root, "absent.txt"), join(f.project, "dangling.txt"))
    await call(f, run.session_id, { mode: "save-artifact", name: "a.txt", content: "new" })
    const write = (path: string) =>
      call(f, run.session_id, { mode: "read-artifact", name: "a.txt", path })
    await expect(write("escape.txt")).rejects.toThrow("outside this run's folder")
    await expect(write("dangling.txt")).rejects.toThrow()
    expect(existsSync(join(f.root, "absent.txt"))).toBe(false)
    await expect(
      call(f, run.session_id, { mode: "save-artifact", name: "b.txt", path: "escape.txt" }),
    ).rejects.toThrow("outside this run's folder")
    await write("inner.txt")
    await write("fresh.txt")
    expect(readFileSync(outside, "utf8")).toBe("keep")
    expect(readFileSync(join(f.project, "real.txt"), "utf8")).toBe("new")
    expect(readFileSync(join(f.project, "fresh.txt"), "utf8")).toBe("new")
  })

  test("a session continued after its folder was removed saves from where it is now", async () => {
    const f = fixture()
    const id = await f.create({ location: { kind: "on-demand" } })
    const run = await dispatch(f, id)
    f.host.finish(run.session_id, "succeeded")
    await f.engine.tick()
    expect(f.store.location(run.id)!.state).toBe("removed")
    writeFileSync(join(f.project, "more.txt"), "m")
    expect(
      await call(f, run.session_id, { mode: "save-artifact", name: "more.txt", path: "more.txt" }),
    ).toMatchObject({ revision: 1 })
  })

  test("an Architect saves from its scratch folder by its path", async () => {
    const f = fixture()
    const id = await f.create({ kind: "architect", location: { kind: "on-demand" } })
    const run = await dispatch(f, id)
    const file = join(f.store.location(run.id)!.directory, "notes.md")
    writeFileSync(file, "# Notes")
    expect(
      await call(f, run.session_id, { mode: "save-artifact", name: "notes.md", path: file }),
    ).toMatchObject({ revision: 1 })
  })
})

test("an old recorded child with a later human input is free while Stop drains", async () => {
  const f = fixture()
  const id = await f.create()
  const run = await dispatch(f, id)
  const session = f.host.sessions.get(run.session_id)!
  session.background = 1
  await f.operations.stop(run.id)
  expect(f.store.run(run.id)!.state).toBe("stopping")
  expect(
    JSON.parse(f.store.run(run.id)!.stopped_sessions!).map((session: { id: string }) => session.id),
  ).toContain("ses_child_0")
  f.host.sessions.set("ses_child_0", {
    ...session,
    background: 0,
    busy: true,
    continuedBy: "msg_person",
    messages: [{ id: "msg_person", text: "Person continues this child" }],
  })
  session.jobs = [
    {
      id: "job_child",
      childID: "ses_child_0",
      ownerID: run.session_id,
      kind: "subagent",
      title: "child",
      startedAt: START,
      running: true,
    },
  ]
  f.host.calls.length = 0
  await f.engine.tick()
  expect(f.host.calls).not.toContain("interrupt ses_child_0")
  expect(f.host.calls).not.toContain("job job_child")
  expect(f.host.sessions.get("ses_child_0")!.busy).toBe(true)
  expect(f.store.run(run.id)!.state).toBe("cancelled")
})

test("a recorded owned child's job is stopped by binding even when registered after a later root input", async () => {
  const f = fixture()
  const id = await f.create()
  const run = await dispatch(f, id)
  const session = f.host.sessions.get(run.session_id)!
  session.background = 1
  await f.operations.stop(run.id)
  Object.assign(session, {
    busy: true,
    continuedBy: "msg_person",
    continuedAt: NINE + 10,
    jobs: [
      {
        id: "job_original_child",
        childID: "ses_child_0",
        ownerID: run.session_id,
        kind: "subagent",
        title: "Original child",
        startedAt: NINE + 20,
        running: true,
      },
    ],
  })
  f.host.calls.length = 0
  await f.engine.tick()
  expect(f.host.calls).toContain("job job_original_child")
  expect(f.host.calls).toContain("interrupt ses_child_0")
  expect(f.host.calls).not.toContain(`interrupt ${run.session_id}`)
})

test("untaken claim release waits for current unbound child work before moving in place", async () => {
  const f = fixture()
  const id = await f.create()
  const run = await dispatch(f, id)
  f.host.fail.interrupt = "unreachable"
  await f.operations.stop(run.id)
  delete f.host.fail.interrupt
  const session = f.host.sessions.get(run.session_id)!
  Object.assign(session, { busy: false, cutOff: true, background: 1 })
  f.host.took = async () => false
  f.host.calls.length = 0
  await f.engine.tick()
  expect(f.host.calls).not.toContain(`move ${run.session_id}`)
  expect(f.host.calls).not.toContain("interrupt ses_child_0")
  expect(f.store.run(run.id)!.state).toBe("stopping")
  session.background = 0
  await f.engine.tick()
  expect(f.host.calls).toContain(`move ${run.session_id}`)
  expect(f.store.run(run.id)!.state).toBe("cancelled")
})

test("a later root input keeps its cut-off restart claim when the old Stop settles", async () => {
  const f = fixture()
  const id = await f.create()
  const run = await dispatch(f, id)
  f.host.fail.interrupt = "unreachable"
  await f.operations.stop(run.id)
  delete f.host.fail.interrupt
  const session = f.host.sessions.get(run.session_id)!
  Object.assign(session, {
    busy: false,
    cutOff: true,
    continuedBy: "msg_person",
    continuedAt: NINE + 1,
  })
  f.host.calls.length = 0
  await f.engine.tick()
  expect(f.host.calls).not.toContain(`prompt ${run.message_id}`)
  expect(f.host.calls).not.toContain(`move ${run.session_id}`)
  expect(session.cutOff).toBe(true)
  expect(f.store.run(run.id)!.state).toBe("cancelled")
})

test("a failed prompt does not adopt another input's active turn", async () => {
  const f = fixture()
  const id = await f.create()
  const create = f.host.create.bind(f.host)
  f.host.create = async (input) => {
    await create(input)
    const session = f.host.sessions.get(input.id)!
    session.busy = true
    session.busyAt = NINE + 1
    session.messages.push({ id: "other-person-input", text: "Unrelated work" })
  }
  f.host.fail.prompt = "not admitted"
  const run = await dispatch(f, id)
  expect(run.state).toBe("failed")
  expect(run.error).toContain("not admitted")
  expect(f.host.sessions.get(run.session_id)?.busy).toBe(true)
  expect(f.host.calls).not.toContain(`interrupt ${run.session_id}`)
})
