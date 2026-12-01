import { expect, test } from "bun:test"
import { Effect } from "effect"
import { writeFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { fixture, callContext } from "./fixture.ts"
import {
  candidatePage,
  deliveryPage,
  lookupPage,
  setDeliveryPolicy,
} from "../../../src/gambits/delivery/records.ts"
import { deliveryEvidence } from "../../../src/gambits/delivery/evidence.ts"
import { prepareRepairGambits } from "../../../src/gambits/delivery/repair.ts"
import { selectGambits, failureSignature } from "../../../src/gambits/delivery/selection.ts"
import type { TaskSpec } from "../../../src/task.ts"
import type { GambitCandidate } from "../../../src/gambits/store.ts"
import { TaskRepository } from "../../../src/storage.ts"
import { ProjectIndex } from "../../../src/context/index.ts"
import { registerTaskTools } from "../../../src/tools.ts"
import { prepareTaskGambits } from "../../../src/gambits/delivery/prepare.ts"

test("registered task packet delivers concise exact-version advice once; originals expand without another exposure", async () => {
  const f = await fixture()
  const attempt = await f.taskAndAttempt()
  expect(String((await f.fetch(attempt)).content)).not.toContain("Applicable Gambit")
  f.gambits.setSettings(f.projectKey, { initializedAt: Date.now() })
  const output = String((await f.fetch(attempt)).content)
  expect(output).toContain("Applicable Gambit")
  expect(output).toContain("solid-js@1.9.18")
  expect(output).toContain("createSignal")
  expect(output).not.toContain("ORIGINAL-EXAMPLE")
  expect(output).toContain("Repository map")
  expect(output).toContain("Source context")
  expect(String((await f.fetch(attempt)).content)).not.toContain("Applicable Gambit")
  const read = await Effect.runPromise(
    f.tools
      .get("lz-read-gambit")!
      .execute({ candidateID: f.candidate.id, taskID: attempt.task_id }, callContext()),
  )
  expect(String(read.content)).toContain("ORIGINAL-EXAMPLE")
  const entries = deliveryPage(f.repository, f.projectKey)
  expect(entries).toHaveLength(1)
  expect(entries[0]!.receipt).toMatchObject({
    route: { providerID: "exact", id: "worker", variant: "high" },
    arm: "with",
    trigger: "upfront",
  })
  expect(entries[0]!.receipt.tokens).toBeGreaterThan(0)
  expect(entries[0]!.receipt.preparationMs).toBeGreaterThan(0)
  expect(lookupPage(f.repository, f.projectKey).length).toBeGreaterThan(0)
  expect(f.assertions).toContain("lz-read-gambit")
  f.denied.add("lz-read-gambit")
  await expect(
    Effect.runPromise(
      f.tools
        .get("lz-read-gambit")!
        .execute({ candidateID: f.candidate.id, taskID: attempt.task_id }, callContext()),
    ),
  ).rejects.toThrow("Permission denied")
})

test("a replacement tool/index/database handle cannot expose the same upfront revision again", async () => {
  const f = await fixture()
  f.gambits.setSettings(f.projectKey, { initializedAt: Date.now() })
  const attempt = await f.taskAndAttempt()
  await f.fetch(attempt)
  const path = f.repository.path
  f.index.close()
  f.repository.close()
  const repository = new TaskRepository(path, f.root)
  const index = new ProjectIndex(
    f.root,
    join(f.root, "replacement-cache"),
    repository,
    async () => true,
  )
  try {
    await Effect.runPromise(Effect.scoped(registerTaskTools(f.ctx, repository, index)))
    expect(String((await f.fetch(attempt)).content)).not.toContain("Applicable Gambit")
    expect(deliveryPage(repository, f.projectKey)).toHaveLength(1)
  } finally {
    index.close()
    repository.close()
  }
})

test("readable packet delivers to the assigned native agent, not another agent in its session", async () => {
  const f = await fixture()
  f.gambits.setSettings(f.projectKey, { initializedAt: Date.now() })
  const attempt = await f.taskAndAttempt("custom-worker", "custom-native")
  const fetchAs = (agent: string) =>
    Effect.runPromise(
      f.tools
        .get("lz-get-task")!
        .execute(
          { taskID: attempt.task_id, format: "instructions" },
          callContext(attempt.session_id, agent),
        ),
    )
  expect(String((await fetchAs("auditor")).content)).not.toContain("Applicable Gambit")
  expect(String((await fetchAs("custom-native")).content)).toContain("Applicable Gambit")
  expect(deliveryPage(f.repository, f.projectKey)).toHaveLength(1)
})

test("an input replaced during optional tokenization cannot reserve exposure for the old input", async () => {
  const f = await fixture()
  f.gambits.setSettings(f.projectKey, { initializedAt: Date.now() })
  const attempt = await f.taskAndAttempt()
  const result = await prepareTaskGambits({
    repository: f.repository,
    index: {
      root: f.index.root,
      readPackageFile: f.index.readPackageFile.bind(f.index),
      countTokens: async (text) => {
        const count = await f.index.countTokens(text)
        f.repository.atomic((db) =>
          db
            .query("UPDATE runner_attempts SET message_id=? WHERE id=?")
            .run("new-input", attempt.id),
        )
        return count
      },
    },
    task: f.repository.get(attempt.task_id)!,
    sessionID: attempt.session_id,
    agent: "lazers-implementor",
    instructions: "",
  })
  expect(result).toBe("")
  expect(deliveryPage(f.repository, f.projectKey)).toHaveLength(0)
  expect(String((await f.fetch(attempt)).content)).toContain("Applicable Gambit")
  expect(deliveryPage(f.repository, f.projectKey)[0]!.receipt.assignedMessageID).toBe("new-input")
})

test("a new immutable candidate revision starts new exposure; retiring its latest version never revives old guidance", async () => {
  const f = await fixture()
  f.gambits.setSettings(f.projectKey, { initializedAt: Date.now() })
  const attempt = await f.taskAndAttempt()
  await f.fetch(attempt)
  f.gambits.moveRun(f.run.id, "waiting-capacity", {})
  f.gambits.moveRun(f.run.id, "creating", {})
  f.gambits.moveRun(f.run.id, "running", {})
  f.gambits.moveRun(f.run.id, "completed", {})
  const run = f.gambits.createRun({
    projectKey: f.projectKey,
    inventoryID: f.run.inventoryID,
    purpose: "review",
    parentSessionID: "owner",
    sessionID: "builder-next",
    messageID: "builder-input-next",
    route: f.run.route,
    inputHash: "new-source-identity",
  })
  const next = f.gambits.addCandidate({
    projectKey: f.projectKey,
    gambitID: f.candidate.gambitID,
    runID: run.id,
    packageName: f.candidate.packageName,
    packageVersion: f.candidate.packageVersion,
    payload: {
      ...(f.candidate.payload as object),
      guidance: {
        ...(f.candidate.payload as { guidance: object }).guidance,
        action: "Preserve the owner through final cleanup as well as its consumers.",
      },
    },
  })
  expect(next.revision).toBe(2)
  await f.fetch(attempt)
  expect(deliveryPage(f.repository, f.projectKey).map((row) => row.receipt.revision)).toEqual([
    1, 2,
  ])
  f.repository.atomic((db) =>
    db.query("UPDATE gambit_candidates SET state='retired' WHERE id=?").run(next.id),
  )
  expect(candidatePage(f.repository, f.projectKey)).toHaveLength(0)
  expect(String((await f.fetch(attempt)).content)).not.toContain("Applicable Gambit")
  expect(f.gambits.candidate(f.candidate.id)!.revision).toBe(1)
})

test("current lock/source overlays, permissions, disabled delivery and disabled optional trials do not block work", async () => {
  const f = await fixture()
  f.gambits.setSettings(f.projectKey, { initializedAt: Date.now() })
  const attempt = await f.taskAndAttempt()
  setDeliveryPolicy(f.repository, f.projectKey, { enabled: false, trials: true })
  expect(String((await f.fetch(attempt)).content)).toContain("Done when")
  expect(deliveryPage(f.repository, f.projectKey)).toHaveLength(0)
  setDeliveryPolicy(f.repository, f.projectKey, { enabled: true, trials: false })
  expect(String((await f.fetch(attempt)).content)).not.toContain("Applicable Gambit")
  setDeliveryPolicy(f.repository, f.projectKey, { enabled: true, trials: true })
  f.denied.add("bun.lock")
  expect(String((await f.fetch(attempt)).content)).not.toContain("Applicable Gambit")
  f.denied.clear()
  writeFileSync(
    join(f.root, "bun.lock"),
    (await Bun.file(join(f.root, "bun.lock")).text()).replaceAll("1.9.18", "1.9.19"),
  )
  expect(String((await f.fetch(attempt)).content)).not.toContain("Applicable Gambit")
  writeFileSync(
    join(f.root, "bun.lock"),
    (await Bun.file(join(f.root, "bun.lock")).text()).replaceAll("1.9.19", "1.9.18"),
  )
  writeFileSync(join(f.root, "src/main.ts"), 'import { createEffect } from "solid-js"\n')
  writeFileSync(join(f.root, "src/sibling.ts"), 'import { createSignal } from "solid-js"\n')
  expect(String((await f.fetch(attempt)).content)).not.toContain("Applicable Gambit")
  expect(deliveryPage(f.repository, f.projectKey)).toHaveLength(0)
})

test("optional task-hash assignments remain stable across reloads and never withhold a rescue", async () => {
  const f = await fixture()
  f.gambits.setSettings(f.projectKey, { initializedAt: Date.now() })
  const a = await f.taskAndAttempt("one")
  const b = await f.taskAndAttempt("two", "lazers-implementor", "without")
  await Promise.all([f.fetch(a), f.fetch(a)])
  expect(String((await f.fetch(b)).content)).not.toContain("Applicable Gambit")
  const [withArm, withoutArm] = deliveryPage(f.repository, f.projectKey).map(
    (entry) => entry.receipt,
  )
  expect([withArm?.arm, withoutArm?.arm]).toEqual(["with", "without"])
  expect(withoutArm?.tokens).toBe(0)
  expect(String((await f.fetch(b)).content)).not.toContain("Applicable Gambit")
  const packet = await prepareRepairGambits(
    f.repository,
    f.index,
    b,
    "Signal owner disposed unexpectedly",
  )
  expect(deliveryPage(f.repository, f.projectKey)).toHaveLength(2)
  expect(packet?.()).toContain("Applicable Gambit")
  const rescue = deliveryPage(f.repository, f.projectKey).at(-1)!.receipt
  expect(rescue).toMatchObject({ arm: "rescue", attemptID: b.id, sourceAttemptID: b.id })
  expect(deliveryEvidence(f.repository, rescue).evidenceClass).toBe("rescue-observational")
  expect(deliveryEvidence(f.repository, rescue).exposure).toBe("native-prompt-unconfirmed")
})

test("selection rejects wrong project/version/workspace/API/retired/conflicting instructions and duplicate advice", async () => {
  const f = await fixture()
  const attempt = await f.taskAndAttempt()
  const task = f.repository.get(attempt.task_id)!
  const select = (candidate: GambitCandidate, current: TaskSpec = task, instructions = "") =>
    selectGambits({
      candidates: [candidate],
      projectKey: f.projectKey,
      inventory: f.inventory,
      task: current,
      instructions,
    })
  expect(select(f.candidate)).toHaveLength(1)
  expect(select({ ...f.candidate, projectKey: "other" })).toHaveLength(0)
  expect(select({ ...f.candidate, packageVersion: "2" })).toHaveLength(0)
  expect(select({ ...f.candidate, state: "retired" })).toHaveLength(0)
  const payload = f.candidate.payload as { applicability: { workspace: string; apis: string[] } }
  expect(
    select({
      ...f.candidate,
      payload: { ...payload, applicability: { ...payload.applicability, workspace: "other" } },
    }),
  ).toHaveLength(0)
  expect(
    select({
      ...f.candidate,
      payload: { ...payload, applicability: { ...payload.applicability, apis: ["createEffect"] } },
    }),
  ).toHaveLength(0)
  expect(
    select(f.candidate, {
      ...task,
      proposal: {
        ...task.proposal,
        constraints: ["Do not preserve the signal owner until consumers finish."],
      },
    }),
  ).toHaveLength(0)
  expect(
    select(f.candidate, task, "Preserve the signal owner until its consumers finish."),
  ).toHaveLength(0)
})

test("real subsequent check links retain original failure, distinguish recurrence from absence, and survive cleanup", async () => {
  const f = await fixture()
  f.gambits.setSettings(f.projectKey, { initializedAt: Date.now() })
  const attempt = await f.taskAndAttempt()
  const original = "Signal owner disposed unexpectedly: /private/work/main.ts:44 ses_abcdefgh"
  const addCheck = (id: string, error: string, exitCode: number, at: number, aborted = false) =>
    f.repository.atomic((db) =>
      db
        .query(
          "INSERT INTO runner_evidence(id,plan_id,task_id,attempt_id,kind,artifact,body,created_at) VALUES(?,?,?,?,'verification','artifact',?,?)",
        )
        .run(
          id,
          attempt.plan_id,
          attempt.task_id,
          attempt.id,
          JSON.stringify({
            id: "tests",
            command: "bun test --timeout 120000 src/main.test.ts",
            exitCode,
            aborted,
            timedOut: false,
            stdout: "",
            stderr: error,
            startedAt: at,
            endedAt: at + 1,
          }),
          at + 1,
        ),
    )
  addCheck("original", original, 1, Date.now() - 100)
  const packet = await prepareRepairGambits(
    f.repository,
    f.index,
    attempt,
    "Fix every failing check.",
    [
      {
        id: "original",
        attemptID: attempt.id,
        check: {
          command: "bun test --timeout 120000 src/main.test.ts",
          stdout: "",
          stderr: original,
        },
      },
    ],
  )
  expect(packet?.()).toContain("Applicable Gambit")
  const receipt = deliveryPage(f.repository, f.projectKey)[0]!.receipt
  expect(receipt.sourceEvidenceIDs).toEqual(["original"])
  addCheck("recurred", original, 1, receipt.at + 1)
  addCheck("passed", "all tests passed", 0, receipt.at + 4)
  addCheck("aborted", original, 0, receipt.at + 6, true)
  rmSync(join(f.root, "src"), { recursive: true })
  f.repository.atomic((db) =>
    db.query("UPDATE gambit_candidates SET state='retired' WHERE id=?").run(f.candidate.id),
  )
  const evidence = deliveryEvidence(f.repository, receipt)
  expect(
    evidence.checks.map((check) => [check.evidenceID, check.passed, check.targetFailure]),
  ).toEqual([
    ["recurred", false, "observed"],
    ["passed", true, "not-observed"],
    ["aborted", false, "unavailable"],
  ])
  expect(evidence.measurement.marketCost).toBeNull()
  expect(
    f.repository.read(
      (db) =>
        db
          .query<{ body: string }, []>("SELECT body FROM runner_evidence WHERE id='original'")
          .get()!.body,
    ),
  ).toContain(original)
  expect(failureSignature(original)).not.toContain("ses_abcdefgh")
  expect(() =>
    f.repository.atomic((db) => db.query("DELETE FROM gambit_deliveries").run()),
  ).toThrow("immutable")
})
