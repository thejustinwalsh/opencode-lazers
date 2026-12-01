import { Database } from "bun:sqlite"
import { afterEach, beforeEach, expect, test } from "bun:test"
import { installAttemptAgentSchema } from "./attempt-agent-schema.ts"
import { attemptAgentProjection } from "./attempt-agent-projection.ts"
import { trajectoryAgentAttemptsSource } from "../streams/sources/trajectory-agent-attempts.ts"
import { ensureProjectionStateSchema, openProjectionState } from "../projections/lifecycle.ts"
import { startProjection } from "../projections/owner.ts"
import { makeFixture } from "../../test/trajectory/fixture.ts"
import { readerPool } from "../streams/pool.ts"
import { registerStreams } from "../streams/rpc.ts"
import { agentAttemptColumns } from "../streams/sources/trajectory-agent-attempts-ref.ts"
import { readFrame } from "../streams/frame.ts"
import { Effect, Scope } from "effect"
import { loadLazersCore } from "../core/load.ts"
import { schemaModules } from "../database-schema.ts"
import { projectionStatus } from "../projections/lifecycle.ts"
import { attemptWorkerAgent } from "../runner/worker-agent.ts"
import { coreStartupFixture } from "../../test/core-startup/fixture.ts"

let startup: ReturnType<typeof coreStartupFixture>

beforeEach(() => {
  startup = coreStartupFixture()
})

afterEach(async () => {
  try {
    await Bun.sleep(50)
    startup.assertNoStartupDiagnostics()
  } finally {
    startup.restore()
  }
})

test("backfill and live triggers preserve frozen and qualified legacy identity", async () => {
  const db = new Database(":memory:")
  try {
    db.exec(
      "CREATE TABLE tasks(id TEXT PRIMARY KEY, project_directory TEXT); CREATE TABLE runner_plans(id TEXT PRIMARY KEY, project_directory TEXT, body TEXT); CREATE TABLE runner_attempts(id TEXT PRIMARY KEY, project_directory TEXT, task_id TEXT, plan_id TEXT, started_at INTEGER, policy TEXT)",
    )
    for (let n = 1; n <= 6; n++)
      db.query("INSERT INTO tasks VALUES(?,?)").run(`t${n}`, n === 5 ? "/two" : "/one")
    const plan = db.query("INSERT INTO runner_plans VALUES(?,?,?)")
    plan.run("p", "/one", "{}")
    plan.run("q", "/two", "{}")
    plan.run("custom-plan", "/one", '{"workerAgent":"other"}')
    plan.run("bad-plan", "/one", "broken")
    db.query("INSERT INTO tasks VALUES(?,?)").run("t7", "/one")
    db.query("INSERT INTO tasks VALUES(?,?)").run("t8", "/one")
    const attempt = db.query("INSERT INTO runner_attempts VALUES(?,?,?,?,?,?)")
    attempt.run("custom", "/one", "t1", "p", 4, '{"agent":"ui"}')
    attempt.run("old", "/one", "t2", "p", 3, "{}")
    attempt.run("not-default", "/one", "t3", "custom-plan", 2, "{}")
    attempt.run("bad", "/one", "t4", "p", 1, '{"agent":null}')
    attempt.run("foreign", "/two", "t5", "q", 5, '{"agent":"ui"}')
    attempt.run("malformed", "/one", "t6", "p", 6, "broken")
    attempt.run("bad-plan-explicit", "/one", "t7", "bad-plan", 7, '{"agent":"exact"}')
    attempt.run("bad-plan-omitted", "/one", "t8", "bad-plan", 8, "{}")
    installAttemptAgentSchema(db)
    const page = attemptAgentProjection.backfill[0]!.page(db, "", 0)
    expect(page.done).toBe(true)
    const actions: string[] = []
    const filter = await trajectoryAgentAttemptsSource.authorize!(
      { sessionID: "s", projectDirectory: "/wrong", agentID: "ui" },
      {
        projectID: "p",
        projectDirectory: "/one",
        projectIds: () => [],
        assertRead: async () => {},
        assertAction: async (_s, action) => {
          actions.push(action)
        },
      },
    )
    const rows = (agentID: string) => {
      const query = trajectoryAgentAttemptsSource.filter({ ...filter, agentID })
      return db
        .query(
          `SELECT id,task_id,agent_id FROM trajectory_attempt_agent WHERE ${query.where} ORDER BY started_at DESC,id DESC LIMIT 10`,
        )
        .all(...query.params)
    }
    expect(actions).toEqual(["lz-inspect-trajectory"])
    await expect(
      trajectoryAgentAttemptsSource.authorize!(
        { sessionID: "s", projectDirectory: "/one", agentID: "ui" },
        {
          projectID: "p",
          projectDirectory: "/one",
          projectIds: () => [],
          assertRead: async () => {},
          assertAction: async () => {
            throw new Error("denied")
          },
        },
      ),
    ).rejects.toThrow("denied")
    expect(rows("ui")).toEqual([{ id: "custom", task_id: "t1", agent_id: "ui" }])
    expect(rows("lazers-implementor")).toEqual([
      { id: "old", task_id: "t2", agent_id: "lazers-implementor" },
    ])
    expect(rows("other")).toEqual([])
    expect(rows("exact")).toEqual([{ id: "bad-plan-explicit", task_id: "t7", agent_id: "exact" }])
    db.query("UPDATE runner_attempts SET policy=? WHERE id=?").run('{"agent":"other"}', "custom")
    expect(rows("ui")).toEqual([])
    expect(rows("other")).toEqual([{ id: "custom", task_id: "t1", agent_id: "other" }])
    db.query("UPDATE runner_plans SET body=? WHERE id=?").run('{"workerAgent":"other"}', "p")
    expect(rows("lazers-implementor")).toEqual([])
    db.query("DELETE FROM runner_attempts WHERE id=?").run("custom")
    expect(rows("other")).toEqual([])
    const policyCases = [
      '{"agent":"former","agent":"ui"}',
      '{"agent":"ui","agent":null}',
      '{"agent":"\\u0000"}',
      JSON.stringify({ agent: "😀".repeat(200) }),
      JSON.stringify({ agent: "😀".repeat(201) }),
      JSON.stringify({ agent: "\0" + "😀".repeat(199) }),
      JSON.stringify({ agent: "\0" + "😀".repeat(200) }),
      JSON.stringify({ agent: "é".repeat(200) }),
      JSON.stringify({ agent: "é".repeat(201) }),
      "[]",
      "{}",
    ]
    const planBody = '{"workerAgent":"other","workerAgent":"lazers-implementor"}'
    db.query("UPDATE runner_plans SET body=? WHERE id=?").run(planBody, "p")
    for (const policy of policyCases) {
      db.query("UPDATE runner_attempts SET policy=? WHERE id=?").run(policy, "old")
      const row = db
        .query<{ agent_id: string }, []>(
          "SELECT agent_id FROM trajectory_attempt_agent WHERE id='old'",
        )
        .get()
      expect(row?.agent_id).toBe(attemptWorkerAgent(policy, planBody))
    }
  } finally {
    db.close()
  }
})

test("backfill is paged and selected-agent reads use the project/agent keyset index", () => {
  const db = new Database(":memory:")
  try {
    db.exec(
      "CREATE TABLE tasks(id TEXT PRIMARY KEY, project_directory TEXT); CREATE TABLE runner_plans(id TEXT PRIMARY KEY, project_directory TEXT, body TEXT); CREATE TABLE runner_attempts(id TEXT PRIMARY KEY, project_directory TEXT, task_id TEXT, plan_id TEXT, started_at INTEGER, policy TEXT)",
    )
    db.query("INSERT INTO runner_plans VALUES(?,?,?)").run("p", "/one", "{}")
    const insert = db.query("INSERT INTO runner_attempts VALUES(?,?,?,?,?,?)")
    for (let n = 1; n <= 501; n++) {
      db.query("INSERT INTO tasks VALUES(?,?)").run(`t${n}`, "/one")
      insert.run(`a${n}`, "/one", `t${n}`, "p", n, '{"agent":"custom"}')
    }
    installAttemptAgentSchema(db)
    const first = attemptAgentProjection.backfill[0]!.page(db, "", 0)
    expect(first.done).toBe(false)
    expect(db.query("SELECT COUNT(*) AS n FROM trajectory_attempt_agent").get()).toEqual({ n: 500 })
    const second = attemptAgentProjection.backfill[0]!.page(db, "", first.next)
    expect(second.done).toBe(true)
    expect(db.query("SELECT COUNT(*) AS n FROM trajectory_attempt_agent").get()).toEqual({ n: 501 })
    const plan = db
      .query<{ detail: string }, [string, string]>(
        "EXPLAIN QUERY PLAN SELECT id FROM trajectory_attempt_agent WHERE project_directory=? AND agent_id=? ORDER BY started_at DESC,id DESC LIMIT 10",
      )
      .all("/one", "custom")
    expect(plan.some((row) => row.detail.includes("trajectory_attempt_agent_page"))).toBe(true)
  } finally {
    db.close()
  }
})

test("core startup installs and backfills existing attempts, then releases the projection", async () => {
  const fixture = makeFixture()
  const { directory, repository } = fixture
  const info = {
    projectID: "project",
    projectDirectory: directory,
    directory,
    dataDirectory: directory,
    options: {},
  }
  const status = () => repository.read((db) => projectionStatus(db, attemptAgentProjection.name))
  let core: Awaited<ReturnType<typeof loadLazersCore>> | undefined
  try {
    expect(
      repository.read((db) =>
        db.query("SELECT name FROM sqlite_schema WHERE name='trajectory_attempt_agent'").get(),
      ),
    ).toBeNull()
    core = await loadLazersCore(startup.context(directory, "project"), info)
    expect(
      repository.read((db) =>
        db
          .query("SELECT generation FROM schema_modules WHERE module='trajectory-attempt-agent'")
          .get(),
      ),
    ).toEqual({ generation: schemaModules["trajectory-attempt-agent"].generation })
    expect(status()).toMatchObject({ state: "backfilling", pages: 0 })
    const deadline = Date.now() + 10_000
    while (status()?.state !== "ready" && Date.now() < deadline) await Bun.sleep(20)
    expect(status()).toMatchObject({ state: "ready", pages: 1, last_error: null })
    const rows = repository.read((db) =>
      db.query("SELECT id,agent_id FROM trajectory_attempt_agent ORDER BY id").all(),
    )
    expect(rows).toHaveLength(fixture.attempts.length)
    const readsDeadline = Date.now() + 5_000
    while (
      (startup.calls.sessionList === 0 ||
        startup.calls.inboxList === 0 ||
        startup.calls.messageList === 0 ||
        startup.calls.pricePolicyRead === 0) &&
      Date.now() < readsDeadline
    )
      await Bun.sleep(10)
    expect(startup.calls.sessionList).toBeGreaterThan(0)
    expect(startup.calls.inboxList).toBeGreaterThan(0)
    expect(startup.calls.messageList).toBeGreaterThan(0)
    expect(startup.calls.pricePolicyRead).toBeGreaterThan(0)
    const witness = startProjection(repository.path, directory, attemptAgentProjection)
    witness.release()
    await core.release()
    core = undefined
    const reopened = startProjection(repository.path, directory, attemptAgentProjection)
    try {
      expect(reopened.owner).not.toBe(witness.owner)
      expect(reopened.owner.status()).toMatchObject({ state: "ready", pages: 1 })
    } finally {
      reopened.release()
    }
  } finally {
    await core?.release()
    fixture.close()
  }
})

test("registered stream reads paged attempts only in the authorized canonical project", async () => {
  const fixture = makeFixture()
  ensureProjectionStateSchema(fixture.repository)
  fixture.repository.atomic((db) => {
    installAttemptAgentSchema(db)
    openProjectionState(db, attemptAgentProjection.name, attemptAgentProjection.generation)
    attemptAgentProjection.backfill[0]!.page(db, "", 0)
  })
  const pool = readerPool(fixture.repository.path, { workers: 1 })
  const handlers: Record<string, (input: never, ctx: never) => Effect.Effect<unknown>> = {}
  const changed = Promise.withResolvers<void>()
  const ctx = {
    rpc: {
      register: (_definition: unknown, given: typeof handlers) => {
        Object.assign(handlers, given)
        return Effect.succeed({
          events: {
            emit: (_type: string, data: { stream: string }) =>
              Effect.sync(() => {
                if (data.stream === "selected") changed.resolve()
              }),
          },
        })
      },
    },
  }
  const scope = Effect.runSync(Scope.make())
  try {
    await Effect.runPromise(
      registerStreams(ctx as never, {
        databasePath: fixture.repository.path,
        pool,
        context: {
          projectID: "p",
          projectDirectory: fixture.directory,
          projectIds: () => [],
          assertRead: async () => {},
          assertAction: async (_session, action) => {
            if (action !== "lz-inspect-trajectory") throw new Error("denied")
          },
        },
      }).pipe(Scope.provide(scope)),
    )
    const frame = (await Effect.runPromise(
      handlers.open!(
        {
          stream: "selected",
          source: "trajectory.agent-attempts",
          filter: { sessionID: "s", projectDirectory: "/spoof", agentID: "lazers-implementor" },
          order: "newest",
          window: 1,
        } as never,
        { error: (type: string) => ({ type }) } as never,
      ),
    )) as { data: string }
    const bytes = Uint8Array.from(Buffer.from(frame.data, "base64"))
    const read = readFrame(bytes.buffer, bytes.byteOffset, agentAttemptColumns)
    expect(read.header.count).toBe(1)
    expect(read.row(0).agent_id).toBe("lazers-implementor")
    expect(read.header.after).not.toBe(0)
    const second = (await Effect.runPromise(
      handlers.slide!(
        { stream: "selected", delta: 1 } as never,
        { error: (type: string) => ({ type }) } as never,
      ),
    )) as { data: string }
    const secondBytes = Uint8Array.from(Buffer.from(second.data, "base64"))
    const next = readFrame(secondBytes.buffer, secondBytes.byteOffset, agentAttemptColumns)
    expect(next.header.count).toBe(1)
    expect(next.row(0).id).not.toBe(read.row(0).id)
    fixture.repository.atomic((db) =>
      db
        .query("UPDATE runner_attempts SET policy=json_set(policy,'$.agent','custom') WHERE id=?")
        .run(String(next.row(0).id)),
    )
    await Promise.race([
      changed.promise,
      Bun.sleep(3_000).then(() => {
        throw new Error("Removing the anchored match did not refresh the registered stream")
      }),
    ])
    const refreshed = (await Effect.runPromise(
      handlers.read!({ stream: "selected" } as never, {} as never),
    )) as { data: string }
    const refreshedBytes = Uint8Array.from(Buffer.from(refreshed.data, "base64"))
    const current = readFrame(refreshedBytes.buffer, refreshedBytes.byteOffset, agentAttemptColumns)
    expect(current.header.count).toBe(1)
    expect(current.row(0).id).toBe(read.row(0).id)
  } finally {
    await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as never))
    await pool.close()
    fixture.close()
  }
})
