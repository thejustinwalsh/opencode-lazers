import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { TaskRepository } from "../../storage.ts"
import { CodeReviewIntegrationTargetStore } from "../../code-review/integrations/target-store.ts"
import { installPublication, PublicationStore } from "../publication/store.ts"
import { readReviewWatchIn } from "./review-watch.ts"
import { PrDeliveryService } from "./service.ts"
import { installPrDelivery, type PrDeliveryObservation } from "./store.ts"
import type { PrDeliveryHost } from "./host.ts"

test("a failed enrollment retries after restart and a confirmed request is sent only once", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lz-review-enrollment-"))
  const database = join(directory, "tasks.sqlite")
  const targetID = crypto.randomUUID()
  const taskID = crypto.randomUUID()
  const head = "a".repeat(40)
  let now = 100
  const enrollments: string[][] = []
  const remote: PrDeliveryObservation = {
    repository: "github.com/acme/demo",
    pullRequestNumber: 21,
    pullRequestURL: "https://github.com/acme/demo/pull/21",
    branch: "feature/task",
    head,
    base: "main",
    baseRevision: "b".repeat(40),
    defaultBranch: "main",
    state: "OPEN",
    draft: false,
    mergedAt: null,
    stackStatus: "standalone",
    authoritative: true,
  }
  let repository = new TaskRepository(database, directory)
  new CodeReviewIntegrationTargetStore(repository)
  installPublication(repository)
  installPrDelivery(repository)
  repository.atomic((db) => {
    db.query(
      `INSERT INTO code_review_integration_targets(
        project_directory,target_id,project_id,branch,base_branch,base_revision,
        remote_name,repository,landing_task_id,merge_policy,stack_policy,review_policy_json,
        pull_request_json,observed_head,created_at,updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      directory,
      targetID,
      "project",
      remote.branch,
      "main",
      remote.baseRevision!,
      "github",
      remote.repository,
      taskID,
      "manual",
      "independent",
      JSON.stringify({
        requiredReviewers: ["alice"],
        requiredChecks: [],
        requiredHumanApprovals: 0,
        reviewApps: [],
        promoteDraft: false,
        draftChecks: [],
      }),
      JSON.stringify({ id: "PR_21", number: 21, url: remote.pullRequestURL, title: "Task" }),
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
  const promotionAttempts: boolean[] = []
  const host: PrDeliveryHost = {
    async observePullRequest() {
      return remote
    },
    async enrollPullRequest(input, _signal) {
      if (remote.draft) {
        promotionAttempts.push(input.policy.promoteDraft === true)
        return {
          status: "pending",
          promoted: false,
          requestedReviewers: [],
          missingChecks: ["renamed-job"],
          pendingChecks: [],
          failedChecks: [],
        }
      }
      enrollments.push([...(input.policy.reviewers ?? [])])
      if (enrollments.length === 1) throw new Error("GitHub unavailable")
      return {
        status: "updated",
        promoted: false,
        requestedReviewers: [...(input.policy.reviewers ?? [])],
        missingChecks: [],
        pendingChecks: [],
        failedChecks: [],
      }
    },
  }
  const service = () => new PrDeliveryService({ repository, directory, host, now: () => now })
  try {
    let running = service()
    await running.tick()
    expect(enrollments).toEqual([["alice"]])
    await running.stop()
    repository.close()
    repository = new TaskRepository(database, directory)
    running = service()
    now = 240_100
    await running.tick()
    now += 240_000
    await running.tick()
    expect(enrollments).toEqual([["alice"], ["alice"]])
    remote.draft = true
    repository.atomic((db) =>
      db
        .query("UPDATE code_review_integration_targets SET review_policy_json=? WHERE target_id=?")
        .run(
          JSON.stringify({
            promoteDraft: true,
            draftChecks: ["renamed-job"],
            requiredChecks: [],
            requiredReviewers: [],
            requiredHumanApprovals: 0,
          }),
          targetID,
        ),
    )
    now += 600_000
    await running.tick()
    expect(repository.read((db) => readReviewWatchIn(db, directory, targetID)?.state)).toBe(
      "waiting",
    )
    now += 600_000
    await running.tick()
    const watch = repository.read((db) => readReviewWatchIn(db, directory, targetID))
    expect(watch).toMatchObject({
      state: "reviewSetup",
      brief: "Missing draft checks: renamed-job",
    })

    expect(promotionAttempts).toEqual([false, false])
    const publication = new PublicationStore(repository)
    const input = {
      projectDirectory: directory,
      taskID,
      targetID,
      remote: "github",
      repository: remote.repository,
      headBranch: remote.branch!,
      baseBranch: "main",
    }
    publication.enqueue({ ...input, reviewedCommit: "c".repeat(40) }, now)
    now += 600_000
    await running.tick()
    publication.enqueue({ ...input, reviewedCommit: head }, now)
    now += 600_000
    await running.tick()
    expect(promotionAttempts.slice(-2)).toEqual([false, true])
    await running.stop()
  } finally {
    repository.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
