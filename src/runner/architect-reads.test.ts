import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fingerprint, fingerprintStrings } from "../identity.ts"
import { TaskRepository } from "../storage.ts"
import { meterReads } from "./read-meter.fixture.ts"
import { backfillRenewalCoverage, RunnerStore } from "./store.ts"

/** A compact released-database row seed; tests readers and migrations without the retired writer. */
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

const INPUTS = 3_000
const seeded = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lazers-architect-reads-")))
  const repository = new TaskRepository(join(root, "data", "tasks.sqlite"), root)
  const store = new RunnerStore(repository)
  cleanups.push(() => {
    repository.close()
    rmSync(root, { recursive: true, force: true })
  })
  const ids = Array.from({ length: INPUTS }, (_, index) => `msg_${String(index).padStart(5, "0")}`)
  repository.atomic((db) => {
    db.query(
      `INSERT INTO runner_plans(id,project_directory,owner,revision,version,state,body,model,reason,artifact)
       VALUES('plan-1',?,'owner',1,1,'blocked',?,NULL,NULL,NULL)`,
    ).run(root, JSON.stringify({ priority: 1 }))
    const insert = db.query(
      `INSERT INTO runner_architect_inputs(session_id,message_id,observed_at,native_type,delivery,disposition)
       VALUES('owner',?,?,'user',NULL,'prompt')`,
    )
    ids.forEach((id, index) => insert.run(id, 1_000 + index))
  })
  return { root, repository, store, ids }
}

const seedReleasedRenewal = (f: ReturnType<typeof seeded>, now: number) => {
  const continuity = f.store.saveArchitectContinuity({
    sessionID: "owner",
    decisions: ["ship"],
    unresolvedQuestions: [],
    coverageInputs: [],
    now,
  })
  const coverage = f.store.architectContinuityCoverage("owner")
  const summary = fingerprintStrings(coverage)
  const id = "renewal-released-row"
  f.repository.atomic((db) => {
    db.query(
      `INSERT INTO runner_architect_renewals(
        id,anchor_plan_id,previous_session_id,successor_session_id,directory,model,idle_at,
        generation,state,handoff_message_id,handoff_outbox_id,input_message_id,error,continuity_json,
        started_at,coverage_count,coverage_fingerprint
      ) VALUES(?,?,?,?,?,?,?,?,'creating',?,NULL,NULL,NULL,?,?,?,?)`,
    ).run(
      id,
      "plan-1",
      "owner",
      "successor",
      f.root,
      "model",
      now - 1_000,
      1,
      "handoff",
      JSON.stringify({
        revision: continuity.revision,
        decisions: ["ship"],
        unresolvedQuestions: [],
      }),
      now,
      summary.count,
      summary.fingerprint,
    )
    db.query(
      `INSERT INTO runner_architect_renewal_coverage(renewal_id,session_id,message_id)
       SELECT ?,session_id,message_id FROM runner_architect_continuity_inputs
       WHERE project_directory=? AND session_id=? AND continuity_revision=?`,
    ).run(id, f.root, "owner", continuity.revision)
  })
  return f.store.architectRenewal(id)!
}

test("fingerprintStrings equals fingerprint of the same list", () => {
  for (const list of [[], ["a"], ['b"q', "ü"], Array.from({ length: 1_001 }, (_, i) => `m${i}`)])
    expect(fingerprintStrings(list)).toEqual({ count: list.length, fingerprint: fingerprint(list) })
})

test("a released renewal carries coverage and evidence reads do not enumerate its rows", () => {
  const f = seeded()
  const now = 10_000_000
  const renewal = seedReleasedRenewal(f, now)
  const sorted = f.ids.toSorted()
  expect(renewal.coverage_count).toBe(INPUTS)
  expect(renewal.coverage_fingerprint).toBe(fingerprint(sorted))

  const evidenceOld = meterReads(f.store)
  f.store.read((db) =>
    db
      .query("SELECT message_id FROM runner_architect_renewal_coverage WHERE renewal_id=?")
      .all(renewal.id),
  )
  evidenceOld.stop()
  const evidence = meterReads(f.store)
  expect(f.store.architectRenewalCoverageEvidence(renewal.id)).toEqual({
    revision: 1,
    inputCount: INPUTS,
    inputFingerprint: fingerprint(sorted),
  })
  evidence.stop()
  expect(evidence.of(/renewal_coverage/).rows).toBe(0)
  expect(evidenceOld.of(/renewal_coverage/).rows).toBeGreaterThan(0)

  f.repository.atomic((db) =>
    db
      .query("UPDATE runner_architect_renewals SET coverage_count=NULL,coverage_fingerprint=NULL")
      .run(),
  )
  expect(f.store.architectRenewalCoverageEvidence(renewal.id)?.inputFingerprint).toBe(
    fingerprint(sorted),
  )
  f.repository.atomic(backfillRenewalCoverage)
  expect(f.store.architectRenewal(renewal.id)).toMatchObject({
    coverage_count: INPUTS,
    coverage_fingerprint: fingerprint(sorted),
  })
})
