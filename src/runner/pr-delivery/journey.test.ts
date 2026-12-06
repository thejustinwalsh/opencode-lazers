import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TaskRepository } from "../../storage.ts"
import { CodeReviewIntegrationTargetStore } from "../../code-review/integrations/target-store.ts"
import { installPublication } from "../publication/store.ts"
import { PrDeliveryService } from "./service.ts"
import { installPrDelivery, type PrDeliveryObservation } from "./store.ts"
import type { PrDeliveryHost } from "./host.ts"

test("a task follows its PR across an external split, a closed window of polling, and an observed merge", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lz-delivery-journey-"))
  const path = join(directory, "tasks.sqlite")
  const targetID = crypto.randomUUID()
  const taskID = crypto.randomUUID()
  const repository = "github.com/acme/demo"
  const head = "a".repeat(40)
  const baseRevision = "b".repeat(40)
  const branch = "feature/child"
  const parent = "feature/parent"
  let now = 100
  let remote: PrDeliveryObservation = {
    repository,
    pullRequestNumber: 21,
    branch,
    head,
    base: parent,
    baseRevision,
    defaultBranch: "main",
    state: "OPEN",
    mergedAt: null,
    authoritative: true,
    stack: {
      number: 7,
      repository,
      trunk: "main",
      members: [
        {
          number: 20,
          branch: parent,
          head: baseRevision,
          base: "main",
          state: "OPEN",
          mergedAt: null,
        },
        { number: 21, branch, head, base: parent, state: "OPEN", mergedAt: null },
      ],
    },
  }
  let offline = false
  let intercepted: Promise<PrDeliveryObservation> | undefined
  let reads = 0
  const host: PrDeliveryHost = {
    async observePullRequest(input) {
      expect(input.pullRequestNumber).toBe(21)
      reads++
      if (offline) throw Error("GitHub unavailable")
      if (intercepted) {
        const pending = intercepted
        intercepted = undefined
        return pending
      }
      return remote
    },
  }
  let repo = new TaskRepository(path, directory)
  const start = () => new PrDeliveryService({ repository: repo, directory, host, now: () => now })
  installPublication(repo)
  new CodeReviewIntegrationTargetStore(repo)
  installPrDelivery(repo)
  repo.atomic((db) => {
    db.query(
      `INSERT INTO code_review_integration_targets(project_directory,target_id,project_id,branch,base_branch,base_revision,
      remote_name,repository,landing_task_id,merge_policy,stack_policy,pull_request_json,observed_head,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      directory,
      targetID,
      "project",
      branch,
      parent,
      baseRevision,
      "github",
      repository,
      taskID,
      "manual",
      "independent",
      JSON.stringify({
        id: "PR_21",
        number: 21,
        url: `https://${repository}/pull/21`,
        title: null,
      }),
      head,
      now,
      now,
    )
    db.query("INSERT INTO code_review_integration_target_tasks VALUES(?,?,?,?)").run(
      directory,
      targetID,
      taskID,
      0,
    )
  })
  let service = start()
  const current = () => service.store.read(directory, targetID)!
  const tickWhenDue = async () => {
    expect(current().nextWakeAt).toBeGreaterThan(now)
    now = current().nextWakeAt!
    expect(await service.tick()).toBe(1)
  }
  try {
    expect(await service.tick()).toBe(1)
    expect(current()).toMatchObject({
      state: "stacked",
      currentStackNumber: 7,
      currentBelowPullRequest: 20,
    })
    await service.stop()
    repo.close()
    repo = new TaskRepository(path, directory)
    service = start()
    offline = true
    await tickWhenDue()
    expect(current()).toMatchObject({ currentStackNumber: 7, reason: "GitHub unavailable" })
    offline = false
    remote = { ...remote, base: "main", stack: undefined, stackStatus: "standalone" }
    await tickWhenDue()
    expect(current()).toMatchObject({
      state: "reconcile",
      expectedBaseBranch: parent,
      currentBaseBranch: "main",
      currentStackNumber: null,
      lastStackNumber: 7,
      lastBelowPullRequest: 20,
    })
    await service.replanTaskPR({ targetID, expectedHead: head, baseBranch: "main", baseRevision })
    expect(current().state).toBe("standalone")
    const stale = Promise.withResolvers<PrDeliveryObservation>()
    intercepted = stale.promise
    const oldRead = service.reconcileTaskPR(targetID)
    const replacement = start()
    const readsWhileActive = reads
    expect(await replacement.tick()).toBe(0)
    expect(reads).toBe(readsWhileActive)
    const oldFacts = remote
    now += 120_001
    remote = { ...remote, state: "CLOSED" }
    await replacement.reconcileTaskPR(targetID)
    stale.resolve(oldFacts)
    await expect(oldRead).rejects.toThrow("superseded")
    await replacement.stop()
    expect(current().state).toBe("closed")
    remote = { ...remote, state: "OPEN" }
    await tickWhenDue()
    expect(current().state).toBe("standalone")
    remote = {
      ...remote,
      state: "MERGED",
      mergedAt: "2026-12-05T12:00:00Z",
      mergeCommit: "c".repeat(40),
    }
    await tickWhenDue()
    expect(current()).toMatchObject({
      state: "merged",
      currentMergeCommit: remote.mergeCommit,
      nextWakeAt: null,
      lastStackNumber: 7,
    })
    const settledReads = reads
    now += 24 * 60 * 60 * 1000
    expect(await service.tick()).toBe(0)
    expect(reads).toBe(settledReads)
    const interrupted = Promise.withResolvers<PrDeliveryObservation>()
    intercepted = interrupted.promise
    const controller = new AbortController()
    const cancelledRead = service.reconcileTaskPR(targetID, controller.signal)
    controller.abort(new DOMException("Review action lease expired.", "AbortError"))
    await expect(cancelledRead).rejects.toThrow("Review action lease expired.")
    interrupted.resolve(remote)
    await service.stop()
    expect(current()).toMatchObject({ state: "merged", reason: null })
  } finally {
    await service.stop()
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
