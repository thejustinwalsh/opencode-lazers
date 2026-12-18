import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TaskRepository } from "../storage.ts"
import { PlanningStore, installPlanningSchema, type DecisionRow } from "./store.ts"

const cleanup: (() => void)[] = []
afterEach(() => {
  while (cleanup.length) cleanup.pop()!()
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "lazers-planning-store-"))
  const repository = new TaskRepository(join(root, "tasks.sqlite"), root)
  cleanup.push(() => {
    repository.close()
    rmSync(root, { recursive: true, force: true })
  })
  const store = new PlanningStore(repository)
  const planning = (id = "p1") => {
    store.createPlanning({
      id,
      projectKey: "proj",
      projectDirectory: root,
      sessionId: "s1",
      title: "Plan",
      createdAt: 1,
      updatedAt: 1,
    })
    return id
  }
  return { repository, store, planning }
}

const decision = (id: string, ask: string): DecisionRow => ({
  id,
  projectKey: "proj",
  sessionId: "s1",
  messageId: "m1",
  createdAt: 1,
  askText: ask,
  askChars: ask.length,
  status: "decided",
})

test("installing the schema twice is a no-op", () => {
  const { repository } = fixture()
  installPlanningSchema(repository)
  installPlanningSchema(repository)
  const tables = repository.read((db) =>
    db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE name LIKE 'planning_%'")
      .all(),
  )
  expect(tables.map((row) => row.name)).toContain("planning_tasked")
})

test("native planning pages are keyset ordered, bounded, and project scoped", () => {
  const { store } = fixture()
  const add = (
    id: string,
    projectKey: string,
    sessionId: string,
    createdAt: number,
    revise = true,
  ) => {
    store.createPlanning({
      id,
      projectKey,
      projectDirectory: "/project",
      sessionId,
      title: id,
      createdAt,
      updatedAt: createdAt,
    })
    if (revise) store.appendRevision(id, undefined, {}, {}, {})
  }
  add("p1", "proj", "s1", 10)
  add("p2", "proj", "s1", 10)
  add("p3", "proj", "s1", 10)
  add("draft", "proj", "s1", 11, false)
  add("other-session", "proj", "s2", 12)
  add("other-project", "elsewhere", "s1", 13)

  const first = store.planningPage("proj", "s1", undefined, 2)
  expect(first.items.map((row) => row.id)).toEqual(["p1", "p2"])
  expect(first.next).toBe("p2")
  expect(store.planningPage("proj", "s1", first.next!, 2).items.map((row) => row.id)).toEqual([
    "p3",
  ])
  // A cursor from another project/session is not allowed to alter the scoped page.
  expect(store.planningPage("proj", "s1", "other-project", 2).items.map((row) => row.id)).toEqual([
    "p1",
    "p2",
  ])
})

test("generation 4 question history survives the Architect-answer migration", () => {
  const { repository, store, planning } = fixture()
  const id = planning()
  repository.atomic((db) => {
    const sql = db
      .query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name='planning_questions'")
      .get()!.sql
    db.exec("DROP TABLE planning_questions")
    db.exec(sql.replace("'architect',", ""))
    db.exec("CREATE INDEX planning_questions_planning ON planning_questions(planning_id)")
    db.exec("UPDATE schema_modules SET generation=4 WHERE module='planning'")
  })
  for (const route of ["open", "conversation", "owner", "merged", "owner-answered"] as const)
    store.addQuestion({
      id: route,
      planningId: id,
      reviewId: "r",
      source: "critic",
      revision: 1,
      body: JSON.stringify({ question: route }),
      route,
      answer: "retained answer",
      citationJson: '{"messageID":"m1"}',
      answeredAt: 7,
    })
  const before = store.questions(id)
  installPlanningSchema(repository)
  expect(store.questions(id)).toEqual(before)
  store.updateQuestion("open", {
    route: "architect",
    answer: "Technical answer",
    citationJson: '{"reason":"existing implementation"}',
  })
  expect(store.questions(id).find((q) => q.id === "open")?.route).toBe("architect")
  expect(
    repository.read(
      (db) =>
        db
          .query<{ generation: number }, []>(
            "SELECT generation FROM schema_modules WHERE module='planning'",
          )
          .get()!.generation,
    ),
  ).toBe(5)
  installPlanningSchema(repository)
  expect(store.questions(id)).toHaveLength(5)
})

test("recording the same session and message decision twice keeps the first row", () => {
  const { store } = fixture()
  const node = (decisionId: string) => ({ decisionId, nodeId: "root", depth: 0 })
  expect(store.recordDecision(decision("d1", "first"), [node("d1")])).toBe(true)
  expect(store.recordDecision(decision("d2", "second"), [node("d2")])).toBe(false)
  expect(store.decision("s1", "m1")?.askText).toBe("first")
  expect(store.decisionNodes("d2")).toEqual([])
  expect(store.decisionNodes("d1")).toHaveLength(1)
})

test("a revision written from a stale revision reports a conflict and writes nothing", () => {
  const { store, planning } = fixture()
  const id = planning()
  expect(store.appendRevision(id, undefined, { a: 1 }, {}, {})).toEqual({ revision: 1 })
  expect(store.appendRevision(id, 1, { a: 2 }, {}, {})).toEqual({ revision: 2 })
  expect(store.appendRevision(id, 1, { a: 3 }, {}, {})).toEqual({ conflict: 2 })
  expect(store.revisions(id).map((row) => row.revision)).toEqual([1, 2])
  expect(store.planning(id)?.revision).toBe(2)
  expect(JSON.parse(store.revision(id, 2)!.body)).toEqual({ a: 2 })
})

test("a planning moves only along its machine, and the SQL function refuses the rest", () => {
  const { store, planning } = fixture()
  const id = planning()
  expect(() => store.move(id, "final-review")).toThrow("Invalid planning transition")
  expect(store.planning(id)?.state).toBe("drafted")
  expect(store.move(id, "tasked")).toBe("tasked")
  expect(store.planning(id)?.state).toBe("tasked")
  expect(() => store.move(id, "drafted")).toThrow("Invalid planning transition")
})

test("moving a run from a stale state changes 0 rows", () => {
  const { store, planning } = fixture()
  const id = planning()
  store.createReview({
    id: "r1",
    planningId: id,
    revision: 1,
    stage: "review",
    selectionJson: "[]",
    createdAt: 1,
  })
  store.createRun({
    id: "run1",
    reviewId: "r1",
    agent: "critic",
    attempt: 1,
    state: "starting",
    startedAt: 1,
  })
  expect(store.moveRun("run1", "running", "reviewed")).toBe(0)
  expect(store.run("run1")?.state).toBe("starting")
  expect(store.moveRun("run1", "starting", "running", { sessionId: "c1" })).toBe(1)
  expect(store.run("run1")).toMatchObject({ state: "running", sessionId: "c1" })
  expect(store.moveRun("run1", "running", "failed", { reason: "interrupted" })).toBe(1)
  expect(() => store.moveRun("run1", "failed", "running")).toThrow("Invalid planningRun transition")
})

test("findings, questions and tasked mappings round-trip", () => {
  const { store, planning } = fixture()
  const id = planning()
  store.addFinding({
    id: "f1",
    planningId: id,
    reviewId: "r1",
    runId: "run1",
    source: "critic",
    revision: 1,
    draftId: "a",
    field: "objective",
    body: "{}",
  })
  expect(store.findings(id)[0]).toMatchObject({ resolution: "open", draftId: "a" })
  store.updateFinding("f1", { resolution: "revised", resolvedRevision: 2 })
  expect(store.findings(id)[0]).toMatchObject({ resolution: "revised", resolvedRevision: 2 })
  store.addQuestion({
    id: "q1",
    planningId: id,
    reviewId: "r1",
    source: "critic",
    revision: 1,
    body: "{}",
  })
  store.updateQuestion("q1", { route: "owner" })
  expect(store.questions(id)[0]?.route).toBe("owner")
  store.recordTasked({ planningId: id, draftId: "a", revision: 2, taskId: "t1" })
  expect(store.tasked(id)).toHaveLength(1)
})
