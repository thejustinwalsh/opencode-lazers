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
import { installStackWatchSchema, StackWatchStore } from "../stack-watch/store.ts"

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
      stackStatus: "stacked",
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
            state: "MERGED",
            mergedAt: "2026-12-05T11:00:00Z",
            mergeCommit: "d".repeat(40),
          },
          {
            number: 21,
            branch,
            head,
            base: "main",
            state: "MERGED",
            mergedAt: "2026-12-05T12:00:00Z",
            mergeCommit: "c".repeat(40),
          },
        ],
      },
      containment: {
        status: "checked",
        contained: true,
        compareStatus: "ahead",
        aheadBy: 2,
        behindBy: 0,
        mergeCommit: "c".repeat(40),
        defaultBranch: "main",
        destinationBranch: "main",
      },
    }
    const authorizedMerge = remote
    remote = { ...remote, base: "unrelated", stack: undefined, stackStatus: "standalone" }
    await tickWhenDue()
    expect(current()).toMatchObject({ state: "reconcile", currentBaseBranch: "unrelated" })
    remote = authorizedMerge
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

test("a selected stack survivor requires a PR binding and settles on its trunk after restart", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lz-delivery-selected-trunk-"))
  const path = join(directory, "tasks.sqlite")
  const targetID = crypto.randomUUID()
  const taskID = crypto.randomUUID()
  const repository = "github.com/acme/demo"
  const head = "a".repeat(40)
  const parent = "feature/parent"
  const trunk = "main"
  const mergeCommit = "c".repeat(40)
  const pullRequest = {
    id: "PR_21",
    number: 21,
    url: `https://${repository}/pull/21`,
    title: "Stack survivor",
  }
  const observedInputs: Array<Parameters<PrDeliveryHost["observePullRequest"]>[0]> = []
  let now = 100
  let remote: PrDeliveryObservation = {
    repository,
    pullRequestNumber: 21,
    pullRequestID: "PR_21",
    pullRequestURL: `https://${repository}/pull/21`,
    branch: "feature/child",
    head,
    base: parent,
    baseRevision: "b".repeat(40),
    defaultBranch: trunk,
    state: "OPEN",
    draft: false,
    mergedAt: null,
    stackStatus: "stacked",
    authoritative: true,
    stack: {
      number: 7,
      repository,
      trunk,
      members: [
        {
          number: 20,
          branch: parent,
          head: "b".repeat(40),
          base: trunk,
          state: "OPEN",
          mergedAt: null,
        },
        {
          number: 21,
          branch: "feature/child",
          head,
          base: parent,
          state: "OPEN",
          mergedAt: null,
        },
      ],
    },
  }
  const host: PrDeliveryHost = {
    async observePullRequest(input) {
      observedInputs.push(input)
      const destination = input.mergeDestination?.destinationBranch
      return {
        ...remote,
        ...(remote.state === "MERGED" && destination === remote.base
          ? {
              containment: {
                status: "checked" as const,
                contained: true,
                compareStatus: "ahead" as const,
                aheadBy: 2,
                behindBy: 0,
                mergeCommit,
                defaultBranch: trunk,
                destinationBranch: destination,
              },
            }
          : { containment: { status: "not-required" as const } }),
      }
    },
  }
  let repo = new TaskRepository(path, directory)
  const start = () => new PrDeliveryService({ repository: repo, directory, host, now: () => now })
  installPublication(repo)
  installPrDelivery(repo)
  new CodeReviewIntegrationTargetStore(repo)
  repo.atomic((db) => {
    installStackWatchSchema(db)
    db.query(
      `INSERT INTO code_review_integration_targets(project_directory,target_id,project_id,branch,base_branch,base_revision,
       remote_name,repository,landing_task_id,merge_policy,stack_policy,pull_request_json,observed_head,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      directory,
      targetID,
      "project",
      "feature/child",
      parent,
      "b".repeat(40),
      "github",
      repository,
      taskID,
      "manual",
      "together",
      JSON.stringify(pullRequest),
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
  const watch = new StackWatchStore(repo)
  watch.enroll({
    projectDirectory: directory,
    taskID,
    targetID,
    pullRequestNumber: 21,
    remote: "github",
    repository,
    stackNumber: 7,
  })
  watch.select(
    directory,
    targetID,
    {
      mode: "through",
      through: 21,
      members: [
        { number: 20, branch: parent, head: "b".repeat(40), base: trunk, predecessor: null },
        {
          number: 21,
          branch: "feature/child",
          head,
          base: parent,
          predecessor: 20,
        },
      ],
    },
    trunk,
  )
  let service = start()
  const current = () => service.store.read(directory, targetID)!
  try {
    expect(await service.tick()).toBe(1)
    expect(current()).toMatchObject({ state: "stacked", currentStackNumber: 7 })
    expect(observedInputs.at(-1)).toMatchObject({
      mergeDestination: { destinationBranch: trunk, stackNumber: 7 },
    })
    repo.atomic((db) =>
      db
        .query(
          "UPDATE code_review_integration_targets SET pull_request_json=NULL WHERE target_id=?",
        )
        .run(targetID),
    )
    now = current().nextWakeAt!
    expect(await service.tick()).toBe(1)
    expect(observedInputs.at(-1)).not.toHaveProperty("mergeDestination")
    repo.atomic((db) =>
      db
        .query("UPDATE code_review_integration_targets SET pull_request_json=? WHERE target_id=?")
        .run(JSON.stringify(pullRequest), targetID),
    )
    now = current().nextWakeAt!
    expect(await service.tick()).toBe(1)
    expect(observedInputs.at(-1)).toMatchObject({
      mergeDestination: { destinationBranch: trunk, stackNumber: 7 },
    })
    await service.stop()
    repo.close()
    repo = new TaskRepository(path, directory)
    installPublication(repo)
    installPrDelivery(repo)
    new CodeReviewIntegrationTargetStore(repo)
    service = start()
    remote = {
      ...remote,
      base: trunk,
      baseRevision: "d".repeat(40),
      state: "MERGED",
      mergedAt: "2026-12-05T12:00:00Z",
      mergeCommit,
      stack: {
        number: 8,
        repository,
        trunk,
        members: [
          {
            number: 21,
            branch: "feature/child",
            head,
            base: trunk,
            state: "MERGED",
            mergedAt: "2026-12-05T12:00:00Z",
            mergeCommit,
          },
        ],
      },
      stackStatus: "stacked",
    }
    now = current().nextWakeAt!
    expect(await service.tick()).toBe(1)
    expect(current()).toMatchObject({
      state: "reconcile",
      reviewedHead: head,
    })
    await service.stop()
    repo.close()
    repo = new TaskRepository(path, directory)
    installPublication(repo)
    installPrDelivery(repo)
    new CodeReviewIntegrationTargetStore(repo)
    service = start()
    remote = {
      ...remote,
      defaultBranch: "new-default",
      stack: { ...remote.stack!, number: 7 },
    }
    now = current().nextWakeAt!
    expect(await service.tick()).toBe(1)
    expect(current()).toMatchObject({
      state: "merged",
      reason: null,
      reviewedHead: head,
      currentHead: head,
      currentBaseBranch: trunk,
      currentMergedAt: remote.mergedAt,
      currentMergeCommit: mergeCommit,
      nextWakeAt: null,
    })
    await service.stop()
    repo.close()
    repo = new TaskRepository(path, directory)
    installPublication(repo)
    installPrDelivery(repo)
    new CodeReviewIntegrationTargetStore(repo)
    service = start()
    now += 24 * 60 * 60 * 1000
    expect(await service.tick()).toBe(0)
    expect(current()).toMatchObject({ state: "merged", reason: null, nextWakeAt: null })
  } finally {
    await service.stop()
    repo.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
