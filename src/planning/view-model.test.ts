import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TaskRepository } from "../storage.ts"
import { fieldHashes, PlanningBody, validateBody } from "./draft.ts"
import { planningView } from "./read.ts"
import { PlanningStore } from "./store.ts"

const cleanup: (() => void)[] = []
afterEach(() => {
  while (cleanup.length) cleanup.pop()!()
})

const proposal = (writeScope: string) => ({
  objective: "Open a stored plan from a chat link.",
  exclusions: [],
  constraints: [],
  assumptions: [],
  writeScope: [writeScope],
  context: [],
  acceptance: [{ id: "done", assertion: "It works.", evidence: [] }],
  requirements: { capabilities: [], skills: [], risk: "low" },
  verification: [{ id: "unit", command: "bun test --timeout 120000 x" }],
})
const bodyAt = (scope: string) =>
  PlanningBody.parse({
    title: "Plan",
    ask: "ask",
    plan: { objective: "o", verification: [], acceptance: [] },
    tasks: [{ draftID: "plan-link", proposal: proposal(scope) }],
  })

function stored() {
  const root = mkdtempSync(join(tmpdir(), "lazers-plan-view-"))
  const repository = new TaskRepository(join(root, "tasks.sqlite"), root)
  cleanup.push(() => {
    repository.close()
    rmSync(root, { recursive: true, force: true })
  })
  const store = new PlanningStore(repository)
  store.createPlanning({
    id: "p1",
    projectKey: "proj",
    projectDirectory: root,
    sessionId: "s",
    title: "Plan",
    createdAt: 1,
    updatedAt: 1,
  })
  for (const scope of ["src/a.ts", "src/b.ts"]) {
    const body = bodyAt(scope)
    store.appendRevision("p1", undefined, body, validateBody(body), fieldHashes(body))
  }
  return store
}

test("a finding on a changed field shows stale (r1) and an unchanged one does not", () => {
  const store = stored()
  const finding = (id: string, field: string) =>
    store.addFinding({
      id,
      planningId: "p1",
      reviewId: "r",
      runId: "u",
      source: "critic",
      revision: 1,
      draftId: "plan-link",
      field,
      severity: "major",
      body: JSON.stringify({
        what: `about ${field}`,
        failureScenario: "Wrong target",
        suggestion: "Resolve link",
      }),
    })
  finding("f1", "write-scope")
  finding("f2", "objective")
  const view = planningView(store, "proj", "p1")!
  expect(view.findings.map((f) => [f.id, f.stale])).toEqual([
    ["f1", true],
    ["f2", false],
  ])
  expect(view.findings[0]).toMatchObject({
    revision: 1,
    failureScenario: "Wrong target",
    suggestion: "Resolve link",
  })
  expect(planningView(store, "other", "p1")).toBeUndefined()
})

test("a failed agent shows not-run; absent cost shows no cost row", () => {
  const store = stored()
  store.createReview({
    id: "rv",
    planningId: "p1",
    revision: 2,
    stage: "review",
    selectionJson: "[]",
    createdAt: 1,
  })
  store.createRun({
    id: "u1",
    reviewId: "rv",
    agent: "grounding",
    attempt: 1,
    state: "starting",
    startedAt: 1,
  })
  store.moveRun("u1", "starting", "running")
  store.moveRun("u1", "running", "failed", {
    reason: "interrupted",
    durationMs: 90_000,
    inputTokens: 1000,
  })
  const view = planningView(store, "proj", "p1")!
  expect(view.reviews[0]!.agents).toMatchObject([
    { agent: "grounding", status: "not-run", reason: "interrupted" },
  ])
  expect(view.reviews[0]!.costUSD).toBeUndefined()
})

test("a tasked draft shows its reference and what changed after review", () => {
  const store = stored()
  store.recordTasked({
    planningId: "p1",
    draftId: "plan-link",
    revision: 2,
    reference: "LZ-12",
    changedFieldsJson: JSON.stringify(["writeScope"]),
  })
  expect(planningView(store, "proj", "p1")!.tasked).toEqual([
    { draftID: "plan-link", reference: "LZ-12", changedFields: ["writeScope"] },
  ])
})
