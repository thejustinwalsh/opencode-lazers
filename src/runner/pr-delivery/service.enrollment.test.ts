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
import { enrollPullRequest, reviewMentionBody } from "./review-enrollment.ts"
import { registerProject } from "../../project-key.ts"
import { setProjectSetting } from "../../projects/settings.ts"
import { factsFor, review } from "./review.fixture.ts"

test("review requests retry after restart and reopen once for the next reviewed head", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lz-review-enrollment-"))
  const database = join(directory, "tasks.sqlite")
  const targetID = crypto.randomUUID()
  const taskID = crypto.randomUUID()
  let head = "a".repeat(40)
  let now = 100
  const enrollments: { head: string; reviewer: string }[] = []
  const mentions: string[] = []
  let expireBeforeMention = false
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
    db.exec(`
      CREATE TABLE runner_plans(id TEXT PRIMARY KEY,project_directory TEXT NOT NULL,state TEXT NOT NULL,owner TEXT);
      CREATE TABLE runner_nodes(plan_id TEXT NOT NULL,task_id TEXT NOT NULL,state TEXT NOT NULL,spec_revision INTEGER);
      CREATE TABLE runner_attempts(id TEXT PRIMARY KEY,plan_id TEXT NOT NULL,task_id TEXT NOT NULL,state TEXT NOT NULL);
    `)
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
  let beforePromotion: (() => void) | undefined
  let authorizedAfterReadback: boolean | undefined
  const host: PrDeliveryHost = {
    async observePullRequest() {
      return remote
    },
    async enrollPullRequest(input, signal) {
      if (remote.draft) {
        promotionAttempts.push(input.policy.promoteDraft === true)
        if (beforePromotion) {
          beforePromotion()
          beforePromotion = undefined
          authorizedAfterReadback = input.canPromoteDraft?.()
        }
        return {
          status: "pending",
          promoted: false,
          requestedReviewers: [],
          missingChecks: ["renamed-job"],
          pendingChecks: [],
          failedChecks: [],
        }
      }
      return enrollPullRequest(
        input,
        async (_directory, _executable, args) => {
          if (args.includes("repos/acme/demo/issues/21/comments")) {
            const body = args.find((arg) => arg.startsWith("body="))!.slice(5)
            mentions.push(body)
            remote.review?.comments.push({
              id: 73,
              author: "git-service",
              authorType: "User",
              body,
              createdAt: new Date(now).toISOString(),
              updatedAt: null,
              commit: null,
              path: null,
              line: null,
              url: null,
            })
            return { code: 0, stdout: "{}", stderr: "" }
          }
          if (args.includes("POST")) {
            expect(args).toContain(
              "repos/acme/demo/pulls/21/requested_reviewers" +
                (remote.review?.reviews.length ? "/rerequest" : ""),
            )
            expect(args).toContain("reviewers[]=alice")
            enrollments.push({ head: remote.head!, reviewer: "alice" })
            if (enrollments.length === 1)
              return { code: 1, stdout: "", stderr: "GitHub unavailable" }
            return { code: 0, stdout: "", stderr: "" }
          }
          expect(args).toContain("repos/acme/demo/pulls/21")
          if (input.policy.mentionApps?.length && expireBeforeMention) {
            expireBeforeMention = false
            now += 120_000
          }
          return {
            code: 0,
            stderr: "",
            stdout: JSON.stringify({
              number: 21,
              state: "open",
              draft: false,
              head: { sha: remote.head },
              base: { ref: remote.base, sha: remote.baseRevision },
            }),
          }
        },
        signal,
      )
    },
  }
  const service = () => new PrDeliveryService({ repository, directory, host, now: () => now })
  try {
    let running = service()
    await running.tick()
    expect(enrollments).toEqual([{ head, reviewer: "alice" }])
    await running.stop()
    repository.close()
    repository = new TaskRepository(database, directory)
    running = service()
    now = 240_100
    await running.tick()
    now += 240_000
    await running.tick()
    const firstRound = [
      { head, reviewer: "alice" },
      { head, reviewer: "alice" },
    ]
    expect(enrollments).toEqual(firstRound)

    const previous = head
    head = "e".repeat(40)
    remote.head = head
    remote.review = factsFor(head, { reviews: [review(1, "Alice", "APPROVED", previous)] })
    now += 240_000
    await running.tick()
    expect(enrollments).toEqual(firstRound)

    const targets = new CodeReviewIntegrationTargetStore(repository)
    repository.atomic((db) => targets.advanceObservedHeadIn(db, targetID, previous, head, now))
    now += 240_000
    await running.tick()
    expect(enrollments).toEqual([...firstRound, { head, reviewer: "alice" }])
    expect(repository.read((db) => readReviewWatchIn(db, directory, targetID)?.enrollment)).toEqual(
      {
        head,
        attempted: ["alice"],
      },
    )
    now += 240_000
    await running.tick()
    expect(enrollments).toHaveLength(3)
    expect(mentions).toEqual([])
    const { key } = await registerProject(repository, { directory, opencodeProjectID: "project" })
    setProjectSetting(repository, key, "repositoryReview", {
      requiredHumanApprovals: 0,
      retryTestJobs: [],
      reviewMentionApps: ["@pullfrog", "already-running"],
    })
    remote.review = factsFor(head, {
      viewerLogin: "git-service",
      requestedBots: ["already-running[bot]"],
    })
    const watchBeforeMention = repository.read((db) => readReviewWatchIn(db, directory, targetID))
    now = watchBeforeMention!.openedAt + 479_999
    await running.tick()
    expect(mentions).toEqual([])
    now++
    expireBeforeMention = true
    await running.tick()
    expect(mentions).toEqual([])
    now += 120_000
    await running.tick()
    expect(mentions).toEqual([reviewMentionBody("pullfrog", head)])
    expect(repository.read((db) => readReviewWatchIn(db, directory, targetID))).toMatchObject({
      state: "waiting",
      enrollment: { mentioned: { pullfrog: now } },
    })
    // Lose the local acknowledgement as if the GitHub response was lost before restart.
    repository.atomic((db) =>
      db
        .query(
          "UPDATE runner_pr_review_watches SET snapshot=json_remove(snapshot,'$.enrollment.mentioned') WHERE target_id=?",
        )
        .run(targetID),
    )
    now += 240_000
    await running.tick()
    expect(mentions).toHaveLength(1)
    expect(repository.read((db) => readReviewWatchIn(db, directory, targetID)?.state)).toBe(
      "reviewSetup",
    )
    setProjectSetting(repository, key, "repositoryReview", {
      requiredHumanApprovals: 0,
      retryTestJobs: [],
    })
    remote.review = undefined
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
    expect(promotionAttempts.at(-1)).toBe(false)
    publication.enqueue({ ...input, reviewedCommit: head }, now)
    now += 600_000
    await running.tick()
    expect(promotionAttempts.at(-1)).toBe(true)
    publication.enqueue({ ...input, reviewedCommit: "c".repeat(40) }, now)
    const [initialPublication] = publication.claimDue("publisher", now, 120_000, 1)
    expect(initialPublication).toBeDefined()
    expect(
      publication.markPublished(
        initialPublication!.leaseOwner!,
        initialPublication!.id,
        {
          pullRequestID: "PR_21",
          pullRequestNumber: 21,
          pullRequestURL: remote.pullRequestURL!,
          pullRequestTitle: "Task",
        },
        now,
      ),
    ).toBe(true)
    now += 600_000
    await running.tick()
    expect(promotionAttempts.at(-1)).toBe(true)
    repository.atomic((db) => {
      db.query("INSERT INTO runner_plans(id,project_directory,state) VALUES(?,?,?)").run(
        "specialist-plan",
        directory,
        "running",
      )
      db.query("INSERT INTO runner_nodes(plan_id,task_id,state) VALUES(?,?,?)").run(
        "specialist-plan",
        "specialist-task",
        "running",
      )
      db.query(
        `INSERT INTO runner_pr_check_decisions(
          project_directory,target_id,action_id,action_json,response
        ) VALUES(?,?,?,?,?)`,
      ).run(
        directory,
        targetID,
        "check-action",
        JSON.stringify({
          id: "check-action",
          kind: "checkFailed",
          targetID,
          taskID,
          pullRequestNumber: remote.pullRequestNumber,
          head: "c".repeat(40),
        }),
        JSON.stringify({
          actionID: "check-action",
          taskID,
          outcome: "request-verification",
          commit: head,
          specialistTaskID: "specialist-task",
          planID: "specialist-plan",
        }),
      )
    })
    now += 600_000
    await running.tick()
    expect(promotionAttempts.at(-1)).toBe(false)
    repository.atomic((db) => {
      db.query("UPDATE runner_plans SET state='cleanup-blocked' WHERE id='specialist-plan'").run()
      db.query(
        "UPDATE runner_nodes SET state='accepted' WHERE plan_id='specialist-plan' AND task_id='specialist-task'",
      ).run()
      db.query("UPDATE code_review_integration_targets SET base_revision=? WHERE target_id=?").run(
        "d".repeat(40),
        targetID,
      )
    })
    now += 600_000
    await running.tick()
    expect(promotionAttempts.slice(-3)).toEqual([true, false, true])
    beforePromotion = () =>
      repository.atomic((db) =>
        db
          .query(
            `UPDATE code_review_integration_targets
             SET review_policy_json=json_set(review_policy_json,'$.promoteDraft',json('false'))
             WHERE target_id=?`,
          )
          .run(targetID),
      )
    now += 600_000
    await running.tick()
    expect(promotionAttempts.at(-1)).toBe(true)
    expect(authorizedAfterReadback).toBe(false)
    await running.stop()
  } finally {
    repository.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
