import { expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { fixture } from "../delivery/fixture.ts"
import { GambitService, type GambitServiceDeps } from "../../../src/gambits/service.ts"
import type { GambitHost } from "../../../src/gambits/host.ts"
import { DelegatedAgentCapacity } from "../../../src/runner/delegated-agent-capacity.ts"
import { savedReviewInput } from "../../../src/gambits/evaluation/maintenance.ts"

async function maintenanceFixture() {
  const f = await fixture()
  f.gambits.moveRun(f.run.id, "completed", { reason: "fixture seed" })
  let now = Date.now()
  let live = true
  let calls = 0
  const capacity = new DelegatedAgentCapacity(f.repository, f.projectKey)
  const host: GambitHost = {
    validateParent: async (id) => live && id === "owner",
    observe: async (id) =>
      live && id === "owner"
        ? {
            found: true,
            id,
            projectID: "project",
            agent: "architect",
            directory: f.root,
            archived: false,
            updatedAt: now,
          }
        : { found: false },
    create: async () => {
      calls++
      throw new Error("provider unavailable")
    },
    prompt: async () => {
      calls++
    },
    hasPrompt: async () => false,
    reply: async () => undefined,
    stop: async () => true,
  }
  const deps: GambitServiceDeps = {
    repository: f.repository,
    store: f.gambits,
    capacity,
    host,
    projectID: "project",
    projectKey: Promise.resolve(f.projectKey),
    projectDirectory: f.root,
    indexFor: () => f.index,
    configuredRoute: async () => ({ providerID: "configured", id: "builder", variant: "high" }),
    wake: () => {},
    now: () => now,
  }
  const service = new GambitService(deps)
  const init = await service.initialize({ sessionID: "owner" })
  if (!init.ok || !init.runID) throw new Error("Fixture initialization failed")
  f.gambits.moveRun(init.runID, "completed", { reason: "fixture baseline, no paid call" })
  return {
    ...f,
    deps,
    service,
    capacity,
    calls: () => calls,
    due: () => {
      now += 8 * 86400000
      return now
    },
    setLive: (value: boolean) => {
      live = value
    },
    changeSource: () =>
      writeFileSync(
        join(f.root, "src/main.ts"),
        'import { createSignal } from "solid-js"\nexport const changed = createSignal(2)\n',
      ),
  }
}

test("explicit initialization arms weekly; no new data coalesces across coordinators and skips all native/capacity work", async () => {
  const f = await maintenanceFixture()
  f.due()
  const replacement = new GambitService(f.deps)
  await Promise.all([f.service.tick(), replacement.tick(), f.service.tick()])
  const latest = f.gambits.latestRun(f.projectKey)!
  expect(latest).toMatchObject({ purpose: "review", state: "completed" })
  expect(latest.replyText).toContain("skipped inference")
  expect(f.calls()).toBe(0)
  expect(savedReviewInput(f.repository, latest.id)).toContain("key")
  expect(
    f.gambits
      .latestTransitions(f.projectKey)
      .filter(
        (row) =>
          row.to === "queued" &&
          row.evidence &&
          (row.evidence as { purpose?: string }).purpose === "review",
      ),
  ).toHaveLength(1)
  expect(
    f.repository.read(
      (db) =>
        db
          .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM delegated_agent_admissions")
          .get()!.count,
    ),
  ).toBe(0)
  await replacement.dispose()
  await f.service.dispose()
})

test("changed data queues once with immutable input; Off cancels it and never researches on restart", async () => {
  const f = await maintenanceFixture()
  f.changeSource()
  f.due()
  await f.service.tick()
  const queued = f.gambits.openRun(f.projectKey)!
  expect(queued).toMatchObject({
    purpose: "review",
    state: "queued",
    route: { providerID: "configured", id: "builder", variant: "high" },
  })
  const input = savedReviewInput(f.repository, queued.id)
  expect(input).toContain("evaluations")
  expect((await f.service.setReviewInterval({ sessionID: "owner", interval: "off" })).ok).toBe(true)
  const replacement = new GambitService(f.deps)
  await replacement.tick()
  expect(f.gambits.run(queued.id)?.state).toBe("cancelled")
  expect(f.gambits.openRun(f.projectKey)).toBeUndefined()
  expect(savedReviewInput(f.repository, queued.id)).toBe(input)
  expect(f.calls()).toBe(0)
  await f.service.dispose()
  await replacement.dispose()
})

test("missing parent defers; conclusively rejected creation releases capacity and never automatically retries unchanged input", async () => {
  const f = await maintenanceFixture()
  f.due()
  f.setLive(false)
  await f.service.tick()
  expect(f.gambits.latestRun(f.projectKey)?.state).toBe("deferred-no-parent")
  expect(f.calls()).toBe(0)
  f.setLive(true)
  f.changeSource()
  f.due()
  await f.service.tick()
  const queued = f.gambits.openRun(f.projectKey)!
  await f.service.tick()
  expect(f.calls()).toBe(1)
  expect(f.gambits.run(queued.id)?.state).toBe("failed")
  expect(f.gambits.run(queued.id)?.error).toContain("provider unavailable")
  // The host definitively reports no child/input; admission is no longer held.
  const replacement = new GambitService(f.deps)
  expect(f.gambits.openRun(f.projectKey)).toBeUndefined()
  f.due()
  await replacement.tick()
  expect(f.gambits.openRun(f.projectKey)).toBeUndefined()
  expect(f.gambits.latestRun(f.projectKey)?.replyText).toContain("skipped inference")
  expect(f.calls()).toBe(1)
  expect(
    f.repository.read(
      (db) =>
        db
          .query<{ state: string }, []>(
            "SELECT state FROM delegated_agent_admissions ORDER BY rowid DESC LIMIT 1",
          )
          .get()?.state,
    ),
  ).toBe("released")
  await f.service.dispose()
  await replacement.dispose()
})

test("an unchanged failed rewrite creates no new revision; applicability changes start an unscored candidate", async () => {
  const f = await maintenanceFixture()
  const original = f.gambits.candidate(f.candidate.id)!
  const run = f.gambits.createRun({
    projectKey: f.projectKey,
    inventoryID: f.run.inventoryID,
    purpose: "review",
    parentSessionID: "owner",
    sessionID: "revision-builder",
    messageID: "revision-input",
    inputHash: "new-input",
    route: f.run.route,
  })
  const same = f.gambits.addCandidate({
    projectKey: f.projectKey,
    gambitID: original.gambitID,
    runID: run.id,
    packageName: original.packageName,
    packageVersion: original.packageVersion,
    payload: original.payload,
  })
  expect(same.id).toBe(original.id)
  const payload = original.payload as { applicability: object }
  const changed = f.gambits.addCandidate({
    projectKey: f.projectKey,
    gambitID: original.gambitID,
    runID: run.id,
    packageName: original.packageName,
    packageVersion: original.packageVersion,
    payload: { ...payload, applicability: { ...payload.applicability, paths: ["src/other.ts"] } },
  })
  expect(changed).toMatchObject({ revision: 2, state: "candidate" })
  expect(changed.payload).not.toHaveProperty("score")
  expect(
    f.repository.read(
      (db) =>
        db
          .query<{ count: number }, [string]>(
            "SELECT COUNT(*) AS count FROM gambit_evaluations WHERE candidate_id=?",
          )
          .get(changed.id)!.count,
    ),
  ).toBe(0)
  await f.service.dispose()
})

test("deferred weekly review does not consume evidence it did not send", async () => {
  const f = await maintenanceFixture()
  const attempt = await f.taskAndAttempt()
  await f.fetch(attempt)
  f.setLive(false)
  f.due()
  await f.service.tick()
  expect(f.gambits.latestRun(f.projectKey)?.state).toBe("deferred-no-parent")
  f.setLive(true)
  f.due()
  await f.service.tick()
  expect(f.gambits.openRun(f.projectKey)).toMatchObject({ purpose: "review", state: "queued" })
  expect(f.calls()).toBe(0)
  await f.service.dispose()
})
