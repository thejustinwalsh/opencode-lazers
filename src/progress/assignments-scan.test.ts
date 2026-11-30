import { expect, test } from "bun:test"
import { makeFixture, secondAttemptID } from "./test-fixture.ts"
import { ProgressRecorder, verdictStats } from "./recorder.ts"

test("repeated assignment scans parse each task body once and skip unchanged revisions", () => {
  const fixture = makeFixture()
  try {
    const recorder = new ProgressRecorder(fixture.store, "project")
    const before = verdictStats.parses
    const first = recorder.assignments()
    expect(first.length).toBe(2)
    const firstParses = verdictStats.parses - before
    expect(firstParses).toBeGreaterThan(0)

    // 50 five-second ticks with no database change: no query result is rebuilt and no body parsed.
    for (let tick = 0; tick < 50; tick++) expect(recorder.assignments()).toEqual(first)
    expect(verdictStats.parses - before).toBe(firstParses)

    // A new recorder copy (another plugin location) shares the verdicts: scan, no parse.
    const other = new ProgressRecorder(fixture.store, "project")
    expect(other.assignments()).toEqual(first)
    expect(verdictStats.parses - before).toBe(firstParses)

    // A real change moves the revision; the rescan reflects it, still without re-parsing bodies.
    fixture.store.atomic((db) =>
      db.query("UPDATE runner_attempts SET state='running' WHERE id=?").run(secondAttemptID),
    )
    const changed = recorder.assignments()
    expect(changed.find((value) => value.attemptID === secondAttemptID)?.attemptState).toBe(
      "running",
    )
    expect(verdictStats.parses - before).toBe(firstParses)
  } finally {
    fixture.close()
  }
})

test("assignment scans page through attempts without dropping later rows", () => {
  const fixture = makeFixture()
  try {
    const source = fixture.store.attempts(fixture.receipt.planID)[0]!
    fixture.store.atomic((db) => {
      const insert = db.query(
        `INSERT INTO runner_attempts
         (id,plan_id,project_directory,task_id,number,session_id,message_id,workspace,base_commit,
          artifact,policy,state,started_at,token_count,tool_count,retry_count,cost)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      for (let number = 3; number <= 501; number++) {
        insert.run(
          `page-attempt-${number}`,
          source.plan_id,
          fixture.directory,
          source.task_id,
          number,
          `page-session-${number}`,
          `page-message-${number}`,
          source.workspace,
          source.base_commit,
          source.artifact,
          source.policy,
          source.state,
          source.started_at + number,
          source.token_count,
          source.tool_count,
          source.retry_count,
          source.cost,
        )
      }
    })

    const assignments = new ProgressRecorder(fixture.store, "project").assignments()

    expect(assignments).toHaveLength(501)
    expect(assignments.at(-1)?.attemptID).toBe("page-attempt-501")
  } finally {
    fixture.close()
  }
})
