import { expect, test } from "bun:test"
import { fixture } from "./fixture.ts"
import { readerPool } from "../../../src/streams/pool.ts"
import { openStream } from "../../../src/streams/client.ts"
import { findSource } from "../../../src/streams/source.ts"
import { deliveryPage } from "../../../src/gambits/delivery/records.ts"
import "../../../src/streams/sources/index.ts"

test("shared reader worker streams Gambit originals, lookup overhead and actual subsequent check results", async () => {
  const f = await fixture()
  f.gambits.setSettings(f.projectKey, { initializedAt: Date.now() })
  const attempt = await f.taskAndAttempt()
  await f.fetch(attempt)
  const receipt = deliveryPage(f.repository, f.projectKey)[0]!.receipt
  f.repository.atomic((db) =>
    db
      .query(
        "INSERT INTO runner_evidence(id,plan_id,task_id,attempt_id,kind,artifact,body,created_at) VALUES(?,?,?,?,'verification','artifact',?,?)",
      )
      .run(
        "check",
        attempt.plan_id,
        attempt.task_id,
        attempt.id,
        JSON.stringify({
          id: "tests",
          exitCode: 1,
          timedOut: false,
          startedAt: receipt.at + 1,
          endedAt: receipt.at + 2,
        }),
        receipt.at + 2,
      ),
  )
  const pool = readerPool(f.repository.path, { workers: 1 })
  const read = async (name: string, window = 10) => {
    const source = findSource(name)!
    const stream = openStream(pool, source, {
      filter: {
        sessionID: attempt.session_id,
        projectKey: f.projectKey,
        deliveryID: receipt.id,
      } as never,
      order: name === "gambits.deliveryChecks" ? "oldest" : "newest",
      window,
    })
    try {
      await stream.ready()
      return JSON.parse(JSON.stringify(stream.items)) as Array<Record<string, unknown>>
    } finally {
      stream.close()
    }
  }
  try {
    const list = await read("gambits.deliveries")
    expect(list).toHaveLength(1)
    expect(list[0]!.receipt).toMatchObject({ id: receipt.id, tokens: receipt.tokens })
    const detail = await read("gambits.deliveries", 1)
    expect(JSON.stringify(detail[0]!.original)).toContain("ORIGINAL-EXAMPLE")
    expect(await read("gambits.lookups")).toHaveLength(1)
    expect(await read("gambits.deliveryChecks")).toMatchObject([
      { check_id: "tests", exit_code: 1 },
    ])
    const source = findSource("gambits.deliveries")!
    const actions: string[] = []
    const authorized = await source.authorize?.(
      { sessionID: "reader", projectKey: "wrong" } as never,
      {
        projectID: "project",
        projectDirectory: f.root,
        projectIds: (id) => [id],
        assertRead: async () => {},
        assertAction: async (_session, action) => {
          actions.push(action)
        },
        read: (run) => f.repository.read(run),
      },
    )
    expect(authorized).toMatchObject({ projectKey: f.projectKey })
    expect(actions).toEqual(["lz-read-gambits"])
  } finally {
    await pool.close()
  }
})
