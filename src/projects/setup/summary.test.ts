import { afterEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { projectSetupSummaryIn, savedSetupChecksIn } from "./summary.ts"

const databases: Database[] = []
afterEach(() => {
  for (const db of databases.splice(0)) db.close()
})

function database() {
  const db = new Database(":memory:")
  databases.push(db)
  db.exec(`
    CREATE TABLE lazers_profile_revisions (
      id INTEGER PRIMARY KEY, project_key TEXT, revision INTEGER, state TEXT, payload TEXT
    );
    CREATE TABLE lazers_profile_proofs (
      revision_id INTEGER, outcome TEXT, ran_at INTEGER,
      command_key TEXT, duration_ms INTEGER, timed_out INTEGER
    );
  `)
  return db
}

const project = {
  key: "path:/work/alpha",
  code: "ALP",
  name: "alpha",
  checkouts: ["/work/alpha", "/work/alpha-copy"],
}
const profile = {
  toolchains: [],
  verify: [{ id: "check", command: "bun test" }],
  fix: [],
  env: [],
  audit: "fallow",
  source: { include: ["src/**"], exclude: [] },
}

test("a project with no active revision has an explicit empty setup summary", () => {
  expect(projectSetupSummaryIn(database(), project)).toEqual({
    ...project,
    state: "no-profile",
    revision: null,
    proofDate: null,
    proofCounts: { total: 0, proven: 0, failed: 0, notRun: 0 },
  })
})

test("active setup keeps failed proof evidence dated and separate from profile state", () => {
  const db = database()
  db.query("INSERT INTO lazers_profile_revisions VALUES(1,?,?,?,?)").run(
    project.key,
    1,
    "active",
    JSON.stringify(profile),
  )
  db.query("INSERT INTO lazers_profile_proofs(revision_id,outcome,ran_at) VALUES(1,?,?)").run(
    "proven",
    10,
  )
  db.query("INSERT INTO lazers_profile_proofs(revision_id,outcome,ran_at) VALUES(1,?,?)").run(
    "failed",
    20,
  )
  db.query("INSERT INTO lazers_profile_proofs(revision_id,outcome,ran_at) VALUES(1,?,?)").run(
    "not-run",
    15,
  )

  expect(projectSetupSummaryIn(db, project)).toEqual({
    ...project,
    state: "active",
    revision: 1,
    proofDate: 20,
    proofCounts: { total: 3, proven: 1, failed: 1, notRun: 1 },
  })
})

test("an unreadable active revision stays distinguishable from no profile", () => {
  const db = database()
  db.query("INSERT INTO lazers_profile_revisions VALUES(1,?,?,?,?)").run(
    project.key,
    4,
    "active",
    "{",
  )
  db.query("INSERT INTO lazers_profile_proofs(revision_id,outcome,ran_at) VALUES(1,?,?)").run(
    "failed",
    25,
  )

  expect(projectSetupSummaryIn(db, project)).toMatchObject({
    state: "invalid-unreadable",
    revision: 4,
    proofDate: 25,
    proofCounts: { total: 1, failed: 1 },
  })
})

test("the result joins saved commands to their own proof without borrowing an earlier revision", () => {
  const db = database()
  const verification = [
    { id: "check", command: "bun test --timeout 120000" },
    { id: "lint", command: "bun lint" },
  ] as const
  db.query("INSERT INTO lazers_profile_revisions VALUES(1,?,?,?,?)").run(
    project.key,
    4,
    "active",
    JSON.stringify({ ...profile, verify: verification }),
  )
  db.query("INSERT INTO lazers_profile_proofs VALUES(?,?,?, ?, ?, ?)").run(
    1,
    "failed",
    10,
    "verify:check",
    120000,
    1,
  )
  db.query("INSERT INTO lazers_profile_proofs VALUES(?,?,?, ?, ?, ?)").run(
    2,
    "proven",
    5,
    "verify:lint",
    50,
    0,
  )
  expect(savedSetupChecksIn(db, project.key, 4)).toEqual([
    { ...verification[0], outcome: "failed", durationMs: 120000, timedOut: true },
    { ...verification[1], outcome: "not-run", durationMs: null, timedOut: false },
  ])
  expect(savedSetupChecksIn(db, "path:/work/elsewhere", 4)).toEqual([])
})
