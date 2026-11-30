import { expect, test } from "bun:test"
import { DateTime, Effect } from "effect"
import { drive, fixture, useRuntimeFixtureCleanup } from "../runner/runtime.fixture.ts"
import { installIntegrationReviewSchema } from "../runner/integration-review/schema.ts"
import type { NativeInboxClient } from "../runner/native.ts"
import { config } from "./automata.fixture.ts"
import { AutomataEngine } from "./engine.ts"
import { automataHost } from "./host.ts"
import { automataRoot } from "./location.ts"
import { delegatedSessions } from "./ownership.ts"
import { installAutomataSchema } from "./schema.ts"
import { AutomataStore } from "./store.ts"

useRuntimeFixtureCleanup()

test("stopping an Architect run leaves a worker of its submitted plan to the runner", async () => {
  // The runner's own runtime: a submitted plan and its worker, working.
  const f = fixture({ delayed: true, taskFiles: [{ name: "a", path: "a.txt" }] })
  await f.runtime.command({ requestID: "run", planID: f.receipt.planID, action: "run" }, "owner")
  await drive(f.runtime, 2)
  const worker = f.store
    .attempts(f.receipt.planID)
    .find((attempt) => attempt.state === "running")!.session_id
  installAutomataSchema(f.repository)
  f.repository.atomic(installIntegrationReviewSchema)
  const store = new AutomataStore(f.repository)
  const id = crypto.randomUUID()
  const now = 1_000
  store.save({
    id,
    projectID: "project",
    expectedRevision: 0,
    config: config({ kind: "architect" }),
    now,
  })
  const claimed = store.claimManual({ id, requestID: crypto.randomUUID(), now })
  if (!("run" in claimed)) throw new Error("busy")
  f.repository.atomic((db) =>
    db
      .query("UPDATE automata_runs SET state='running',prompted_at=? WHERE id=?")
      .run(now, claimed.run.id),
  )
  const architect = claimed.run.session_id
  const calls: string[] = []
  const idle = {
    location: { directory: f.root },
    time: {
      updated: DateTime.makeUnsafe(now),
      busy: DateTime.makeUnsafe(now),
      idle: DateTime.makeUnsafe(now + 1),
    },
    tokens: { input: 1, output: 1, cache: { read: 0 } },
    outcome: "succeeded",
  }
  const client = {
    session: {
      list: async ({ parentID }: { parentID?: string }) => ({
        data:
          parentID === architect
            ? [
                {
                  id: worker,
                  location: { directory: f.root },
                  time: { created: now, busy: now + 5 },
                },
              ]
            : [],
        cursor: {},
      }),
      active: async () => ({ [worker]: { type: "running" } }),
      inbox: { list: async () => [] },
    },
    experimental: {
      job: {
        // OpenCode records a child's report for its native parent, whoever started it.
        list: async () => [
          {
            id: worker,
            kind: "subagent",
            childSessionID: worker,
            status: "running",
            description: "task",
            time: { started: now + 5 },
          },
        ],
        cancel: async ({ id: job }: { id: string }) => void calls.push(`cancel ${job}`),
      },
    },
    debug: { location: { list: async () => [] } },
    message: { list: async () => ({ data: [], cursor: {} }) },
  }
  const host = automataHost(
    {
      session: {
        get: () => Effect.succeed(idle),
        interrupt: ({ sessionID }: { sessionID: string }) =>
          Effect.sync(() => void calls.push(`interrupt ${sessionID}`)),
      },
    } as never,
    { connected: (operation) => operation(client as unknown as NativeInboxClient) },
    client as never,
    delegatedSessions(f.repository),
  )
  const engine = new AutomataEngine({
    store,
    host,
    now: () => now,
    projectDirectory: f.root,
    root: automataRoot(f.repository.path),
    title: (value) => value.name,
    task: () => undefined,
  })
  expect(await host.observe(architect)).toMatchObject({
    children: [],
    jobs: [],
    family: [architect],
  })
  await engine.stop(claimed.run.id)
  expect(store.run(claimed.run.id)!.state).toBe("cancelled")
  expect(calls).toEqual([])
  // The runner still has its worker, and takes its work.
  f.completeWorker(worker)
  await f.runtime.tick()
  expect(["verifying", "accepted"]).toContain(f.store.attempts(f.receipt.planID)[0]!.state)
})

test("an owner is looked up by index, whichever table holds it", () => {
  const f = fixture({ taskFiles: [{ name: "a", path: "a.txt" }] })
  f.repository.atomic(installIntegrationReviewSchema)
  installAutomataSchema(f.repository)
  const queries: string[] = []
  const db = {
    query: (sql: string) => {
      queries.push(sql)
      return { all: () => [] }
    },
  }
  delegatedSessions({ read: (run: (db: never) => never) => run(db as never) } as never)(["ses"])
  const scans = f.repository.read((read) =>
    queries.flatMap((sql) =>
      read
        .query<{ detail: string }, [string]>(`EXPLAIN QUERY PLAN ${sql}`)
        .all('["ses"]')
        .map(({ detail }) => detail)
        .filter((detail) => detail.startsWith("SCAN") && !detail.startsWith("SCAN j")),
    ),
  )
  expect(queries).toHaveLength(1)
  expect(scans).toEqual([])
})

test("every session LAZERS delegates is its owner's; a native subagent is the run's", async () => {
  const f = fixture({ delayed: true, taskFiles: [{ name: "a", path: "a.txt" }] })
  await f.runtime.command({ requestID: "run", planID: f.receipt.planID, action: "run" }, "owner")
  await drive(f.runtime, 2)
  f.repository.atomic(installIntegrationReviewSchema)
  const owned = delegatedSessions(f.repository)
  const workers = f.store.attempts(f.receipt.planID).map((attempt) => attempt.session_id)
  expect(workers.length).toBeGreaterThan(0)
  f.repository.atomic((db) => {
    db.query(
      "INSERT INTO planning_runs(id,review_id,agent,attempt,session_id,state,started_at) VALUES('p','r','critic',1,'ses_reviewer','running',1)",
    ).run()
    db.query("INSERT INTO runner_continuations VALUES(?,'ses_continued',NULL,'/d',NULL,1)").run(
      f.receipt.planID,
    )
  })
  expect(owned([...workers, "ses_reviewer", "ses_continued", "ses_native_subagent"])).toEqual(
    new Set([...workers, "ses_reviewer", "ses_continued"]),
  )
  expect(owned([])).toEqual(new Set())
})
