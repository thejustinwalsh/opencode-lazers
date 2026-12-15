import { afterEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import {
  installSetupProgressSchema,
  beginSetupProgress,
  projectSetupProgressIn,
} from "./progress.ts"
import type { ProjectProfile } from "../profile.ts"

const databases: Database[] = []
afterEach(() => {
  for (const db of databases.splice(0)) db.close()
})

const profile: ProjectProfile = {
  toolchains: ["bun"],
  verify: [{ id: "tests", command: "bun test" }],
  fix: [],
  env: [],
  audit: "fallow",
  source: { include: ["src/**"], exclude: [] },
}

function database() {
  const db = new Database(":memory:")
  databases.push(db)
  db.exec(`
    CREATE TABLE lazers_profile_revisions (
      id INTEGER PRIMARY KEY, project_key TEXT, revision INTEGER, state TEXT, payload TEXT
    );
  `)
  installSetupProgressSchema(db)
  db.query("INSERT INTO lazers_profile_revisions VALUES(1,?,?,?,?)").run(
    "project-a",
    3,
    "active",
    JSON.stringify(profile),
  )
  return db
}

function repository(db: Database) {
  return {
    atomic<T>(run: (database: Database) => T): T {
      return db.transaction(() => run(db))()
    },
  } as never
}

test("the projection exposes only safe active and staged profile fields", () => {
  const db = database()
  const handle = beginSetupProgress(repository(db), "project-a", profile, 1_000)
  handle.updatePhase("verify:tests", 1_100)
  handle.recordOutput(1_200)

  expect(projectSetupProgressIn(db, "project-a", 1_201)).toEqual({
    active: { toolchains: ["bun"], audit: "fallow", verify: ["tests"] },
    running: {
      phase: "verify:tests",
      startedAt: 1_100,
      lastOutputAt: 1_200,
      fresh: true,
      staged: { toolchains: ["bun"], audit: "fallow", verify: ["tests"] },
    },
  })
  const raw = JSON.stringify(projectSetupProgressIn(db, "project-a"))
  expect(raw).not.toContain("bun test")
  expect(raw).not.toContain("project-a")
})

test("quiet progress is marked stale without changing profile state", () => {
  const db = database()
  const handle = beginSetupProgress(repository(db), "project-a", profile, 1_000)
  handle.updatePhase("verify:tests", 1_100)

  expect(projectSetupProgressIn(db, "project-a", 1_100 + 2 * 60 * 1000 + 1).running).toMatchObject({
    phase: "verify:tests",
    fresh: false,
  })
  handle.finish()
  expect(projectSetupProgressIn(db, "project-a", 1_500)).toEqual({
    active: { toolchains: ["bun"], audit: "fallow", verify: ["tests"] },
    running: null,
  })
})

test("a retry replaces an older run and late output cannot take it back", () => {
  const db = database()
  const first = beginSetupProgress(repository(db), "project-a", profile, 1_000)
  first.updatePhase("verify:old", 1_100)
  const second = beginSetupProgress(repository(db), "project-a", profile, 2_000)
  second.updatePhase("verify:new", 2_100)

  first.updatePhase("verify:late", 3_000)
  first.recordOutput(3_001)
  expect(projectSetupProgressIn(db, "project-a", 3_002).running).toMatchObject({
    phase: "verify:new",
    startedAt: 2_100,
    lastOutputAt: null,
  })

  first.finish()
  expect(projectSetupProgressIn(db, "project-a", 3_003).running).toMatchObject({
    phase: "verify:new",
  })
  second.finish()
  expect(projectSetupProgressIn(db, "project-a", 3_004).running).toBeNull()
})
