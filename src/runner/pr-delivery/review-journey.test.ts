import { expect, test } from "bun:test"
import { fixture, useRuntimeFixtureCleanup } from "../runtime.fixture.ts"
import { readTaskPrDeliveryIn } from "../../code-review/integrations/task-delivery.ts"
import { nextDuty } from "../task-handoff-view.ts"
import { PROJECT_RECONCILIATION_INTERVAL_MS } from "../scheduler-coordinator.ts"
import { RunnerStore } from "../store.ts"
import { deliverReviewAction, reviewActionInputPrefix } from "./review-action-delivery.ts"
import { TaskRuntime } from "../runtime.ts"
import { feedbackResponses, type FeedbackResponses } from "./feedback-responses.ts"
import { projectsOperations } from "../../projects/rpc.ts"
import { registerProject } from "../../project-key.ts"
import { setProjectSetting, setGlobalSetting } from "../../projects/settings.ts"
import { TaskRepository } from "../../storage.ts"
import { CodeReviewIntegrationTargetStore } from "../../code-review/integrations/target-store.ts"
import { enrollPullRequest } from "./review-enrollment.ts"
import { installPublication, PublicationStore } from "../publication/store.ts"
import { PrDeliveryService } from "./service.ts"
import {
  acknowledgePrFeedback,
  readReviewWatchIn,
  wakeReviewActionsAfterForm,
  type PrReviewAction,
} from "./review-watch.ts"
import { installPrDelivery } from "./store.ts"
import type { PrDeliveryHost } from "./host.ts"
import type { CommentBatch, CommentScores } from "./comment-triage.ts"

import { factsFor, head, observation, review } from "./review.fixture.ts"

useRuntimeFixtureCleanup()

test("PR Watch survives restart, revisits unresolved feedback, and closes after merge", async () => {
  const f = fixture()
  const directory = f.root,
    database = f.repository.path
  f.sessions.set("other-architect", { ...f.sessions.get("owner")!, id: "other-architect" })
  await f.runtime.stop()
  const targetID = crypto.randomUUID()
  const taskID = f.tasks[0]!.id
  const reviewed = head("a")
  let now = 1_000
  let remote = observation(
    reviewed,
    factsFor(reviewed, {
      requestedBots: ["patch-review"],
      checks: [
        {
          name: "Patch-review",
          status: "IN_PROGRESS",
          conclusion: null,
          startedAt: null,
          completedAt: null,
          url: null,
        },
      ],
    }),
  )
  remote.draft = true
  const promotions: string[] = []
  const delivered: PrReviewAction[] = []
  const followUps: PrReviewAction[] = []
  const wakes: number[] = []
  const retries: string[] = []
  let interruptNextJudgment = false
  let judgmentStarted!: () => void
  const waitingForInterruptedJudgment = new Promise<void>((resolve) => {
    judgmentStarted = resolve
  })
  const host: PrDeliveryHost = {
    enrollPullRequest(input, signal) {
      return enrollPullRequest(
        input,
        async (_dir, _exe, args) => {
          if (args[0] === "pr" && args[1] === "ready") {
            promotions.push(remote.head!)
            remote = { ...remote, draft: false }
            throw new Error("Lost response to gh pr ready")
          }
          if (args[0] === "pr" && args[1] === "checks") {
            const checks = remote.review!.checks.map((c) => ({
              name: c.name,
              state: c.conclusion ?? c.status,
            }))
            return { code: 0, stdout: JSON.stringify(checks), stderr: "" }
          }
          if (args[0] !== "api" || !args.includes("repos/acme/review/pulls/73"))
            throw Error("Unexpected gh invocation: " + args.join(" "))
          return {
            code: 0,
            stderr: "",
            stdout: JSON.stringify({
              number: 73,
              state: "open",
              draft: remote.draft,
              head: { sha: remote.head },
              base: { ref: remote.base, sha: remote.baseRevision },
            }),
          }
        },
        signal,
      )
    },
    async retryTestJob(_input, _head, job) {
      retries.push(job.jobID)
    },
    async observePullRequest(input) {
      expect(input.pullRequestNumber).toBe(73)
      return remote.draft && !input.includeDraftReview ? { ...remote, review: undefined } : remote
    },
  }
  let autoAttempts = 0
  const judged: CommentBatch[] = []
  let deferJudgment:
    | {
        started: (action: CommentBatch) => void
        result: Promise<CommentScores>
      }
    | undefined
  const start = (repository: TaskRepository) => {
    const store = new RunnerStore(repository)
    return new PrDeliveryService({
      repository,
      directory,
      host,
      now: () => now,
      wake: (delay) => wakes.push(delay),
      commentJudge: async (batch, _cutoff, signal) => {
        judged.push(batch)
        if (deferJudgment) {
          const { started, result } = deferJudgment
          deferJudgment = undefined
          started(batch)
          return result
        }
        if (interruptNextJudgment) {
          interruptNextJudgment = false
          judgmentStarted()
          await new Promise<never>((_resolve, reject) => {
            if (signal.aborted) reject(signal.reason)
            else signal.addEventListener("abort", () => reject(signal.reason), { once: true })
          })
        }
        return {
          model: "test/jev",
          broad: batch.comments.some((text) => text.includes("thanks")) ? 0.95 : 0.949,
        }
      },
      onReviewAction: async () => {
        autoAttempts++
        throw Error("Merge queue unavailable")
      },
      deliverReviewAction: async (action, signal, lease) => {
        const result = await deliverReviewAction(
          {
            directory,
            projectID: "project",
            store,
            host: f.host,
            validArchitect: (session) =>
              session?.projectID === "project" &&
              session.agent === "architect" &&
              !session.archived,
          },
          action,
          signal,
          lease,
        )
        if (result === "delivered") (action.followUp ? followUps : delivered).push(action)
        return result
      },
    })
  }
  let repository = f.repository
  const { key } = await registerProject(repository, { directory, opencodeProjectID: "project" })
  setProjectSetting(repository, key, "repositoryReview", {
    requiredHumanApprovals: 2,
    retryTestJobs: ["build"],
  })
  installPublication(repository)
  new CodeReviewIntegrationTargetStore(repository)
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
      "feature/review",
      "main",
      head("b"),
      "github",
      "github.com/acme/review",
      taskID,
      "manual",
      "independent",
      JSON.stringify({
        promoteDraft: true,
        draftChecks: ["build"],
        requiredReviewers: [],
        requiredChecks: ["build"],
        requiredHumanApprovals: 0,
      }),
      JSON.stringify({
        id: "PR_73",
        number: 73,
        url: "https://github.com/acme/review/pull/73",
        title: "Review journey",
      }),
      reviewed,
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
  let service = start(repository)
  const tick = async (at = now) => {
    now = at
    await service.tick()
    const row = service.store.read(directory, targetID)!
    if (row.state === "merged") expect(row.nextWakeAt).toBeNull()
    else expect(typeof row.nextWakeAt, "Unmerged task has a scheduled poll").toBe("number")
    return row
  }
  try {
    let row = await tick()
    expect(row.state).toBe("standalone")
    expect(delivered).toEqual([])

    expect(row.nextWakeAt).toBeGreaterThan(now)
    const publication = new PublicationStore(repository)
    publication.enqueue(
      {
        projectDirectory: directory,
        taskID,
        targetID,
        remote: "github",
        repository: remote.repository,
        headBranch: remote.branch!,
        baseBranch: "main",
        reviewedCommit: reviewed,
      },
      now,
    )
    const build = remote.review!.checks[0]!
    build.name = "build"
    await tick(row.nextWakeAt!)
    expect(promotions).toEqual([])
    build.status = "COMPLETED"
    build.conclusion = "SUCCESS"
    await tick(now + 90_000)
    expect(promotions).toEqual([reviewed])
    await service.stop()
    repository.close()
    repository = new TaskRepository(database, directory)
    service = start(repository)
    row = await tick(now + 90_000)
    expect(row.observation?.draft).toBe(false)
    expect(promotions).toEqual([reviewed])
    expect(row.nextWakeAt).toBeGreaterThan(now)
    repository.atomic((db) => {
      db.exec(
        "ALTER TABLE runner_pr_feedback_responses DROP COLUMN outcome; ALTER TABLE runner_pr_feedback_responses DROP COLUMN reply_url",
      )
      db.query("UPDATE schema_modules SET generation=5 WHERE module='runner-pr-delivery'").run()
      const action = {
        id: "old-author-action",
        kind: "feedback",
        targetID,
        taskID,
        brief: "owner: I replied",
        head: reviewed,
      }
      db.query(
        "UPDATE runner_pr_review_watches SET snapshot=json_set(snapshot,'$.state','feedback','$.actionID',?,'$.actionKey','old-author-key') WHERE target_id=?",
      ).run(action.id, targetID)
      db.query(
        "INSERT INTO runner_pr_review_actions(id,project_directory,target_id,action_json,due_at) VALUES(?,?,?,?,?)",
      ).run(action.id, directory, targetID, JSON.stringify(action), now)
    })
    await service.stop()
    repository.close()
    repository = new TaskRepository(database, directory)
    installPrDelivery(repository)
    service = start(repository)
    expect(service.store.read(directory, targetID)?.nextWakeAt).toBe(0)
    const passingBuild = {
      name: "build",
      status: "COMPLETED",
      conclusion: "SUCCESS",
      startedAt: null,
      completedAt: null,
      url: null,
    }
    remote = observation(
      reviewed,
      factsFor(reviewed, { requestedBots: ["patch-review"], checks: [passingBuild] }),
    )
    await tick(now + 4 * 60_000)
    expect(delivered).toEqual([])
    const visitorComment = {
      id: 90,
      author: "visitor",
      authorType: "User" as const,
      body: "Can we support this input?",
      createdAt: "2026-12-05T00:01:00Z",
      updatedAt: null,
      url: null,
      commit: null,
      path: null,
      line: null,
    }
    const prURL = "https://github.com/acme/review/pull/73"
    const moreComments = Array.from({ length: 13 }, (_, index) => ({
      ...visitorComment,
      id: 200 + index,
      body: `Reviewer question ${index}: ` + "🧪".repeat(700),
    }))
    const longReview =
      "Review summary and scope. ".repeat(120) + "\nFinding: retry an interrupted judgment."
    let replyID = 1000
    function reply(itemID: string, outcome: "fix" | "pass", body: string) {
      const facts = remote.review!
      const [kind, id] = itemID.split("/")
      const thread =
        kind === "inline"
          ? facts.threads.find((t) => t.comments.some((c) => c.id === Number(id)))!
          : undefined
      const url = prURL + (thread ? "#discussion_r" : "#issuecomment-") + ++replyID
      const source = prURL + (kind === "review" ? "#pullrequestreview-" : "#issuecomment-") + id
      ;(thread?.comments ?? facts.comments).push({
        ...visitorComment,
        id: replyID,
        url,
        author: "OwNeR",
        createdAt: "2026-12-06T12:00:00Z",
        body: thread ? body : body + " " + source,
      })
      return { itemID, outcome, replyURL: url }
    }
    function response(answers: FeedbackResponses) {
      return { answers, facts: remote.review!, repository: "github.com/acme/review", pr: 73 }
    }
    remote = observation(
      reviewed,
      factsFor(reviewed, {
        checks: [
          passingBuild,
          {
            name: "Patch-review",
            status: "COMPLETED",
            conclusion: "SUCCESS",
            startedAt: null,
            completedAt: "2026-12-05T00:01:00Z",
            url: null,
          },
        ],
        reviews: [review(1, "patch-review", "COMMENTED", reviewed, longReview)],
        comments: [
          visitorComment,
          ...moreComments,
          { ...visitorComment, id: 91, author: "owner" },
          { ...visitorComment, id: 92, author: "unrelated-automation", authorType: "Bot" },
        ],
        threads: [
          {
            id: "thread-1",
            resolved: false,
            outdated: false,
            comments: [
              {
                id: 10,
                author: "patch-review",
                authorType: "Bot",
                body: "Summary is neutral",
                createdAt: "2026-12-05T00:01:00Z",
                updatedAt: null,
                commit: reviewed,
                path: "src/index.ts",
                line: 1,
                url: "https://github.com/acme/review/pull/73#discussion_r10",
              },
            ],
          },
        ],
      }),
    )
    row = await tick(now + 4 * 60_000)
    expect(delivered).toEqual([])
    expect(row.nextWakeAt).toBe(now + 60_000)
    await tick(now + 59_999)
    expect(delivered).toEqual([])
    remote.review!.comments.push({ ...visitorComment, id: 93, body: "One more question" })
    await tick(now + 1)
    expect(delivered).toEqual([])
    await service.stop()
    repository.close()
    repository = new TaskRepository(database, directory)
    service = start(repository)
    remote.review!.comments.push({
      ...visitorComment,
      id: 94,
      author: "OWNER",
      body: "Working on it",
    })
    remote.review!.reviews.push(review(22, "Owner", "COMMENTED", reviewed, "My own review summary"))
    await tick(now + 59_999)
    expect(delivered).toEqual([])
    await tick(now + 1)
    expect(delivered).toHaveLength(1)
    expect(delivered[0]?.kind).toBe("feedback")
    const firstAction = delivered[0]!
    const followUpAt = now + PROJECT_RECONCILIATION_INTERVAL_MS
    expect(firstAction.brief).toContain("Finding: retry an interrupted judgment.")
    expect(firstAction.brief).toContain(prURL + "#pullrequestreview-1")
    expect(firstAction.brief).toContain(prURL + "#discussion_r10")
    expect(firstAction.brief).toContain(prURL + "#issuecomment-90")
    expect(firstAction.brief).toContain(prURL + "#issuecomment-93")
    expect(firstAction.brief).toContain(longReview)
    for (const comment of moreComments) expect(firstAction.brief).toContain(comment.body)
    expect(firstAction.brief).toContain("visitor: Can we support this input?")
    expect(firstAction.brief).toContain("One more question")
    expect(firstAction.brief).not.toContain("owner: Can we support this input?")
    expect(firstAction.brief).not.toContain("Working on it")
    expect(firstAction.brief).not.toContain("My own review summary")
    expect(firstAction.brief).not.toContain("unrelated-automation")
    repository.atomic((db) => {
      db.query(
        "UPDATE runner_pr_review_actions SET action_json=json_set(action_json,'$.brief','old excerpt') WHERE id=?",
      ).run(firstAction.id)
      db.query(
        "UPDATE runner_pr_review_watches SET snapshot=json_set(snapshot,'$.brief','old excerpt') WHERE target_id=?",
      ).run(targetID)
      db.query("UPDATE schema_modules SET generation=7 WHERE module='runner-pr-delivery'").run()
    })
    await service.stop()
    repository.close()
    repository = new TaskRepository(database, directory)
    installPrDelivery(repository)
    service = start(repository)
    await tick(Math.max(now, service.store.read(directory, targetID)!.nextWakeAt!))
    expect(delivered).toHaveLength(1)
    const refreshed = repository.read((db) =>
      db
        .query<{ brief: string }, [string]>(
          "SELECT json_extract(action_json,'$.brief') AS brief FROM runner_pr_review_actions WHERE id=?",
        )
        .get(firstAction.id),
    )
    expect(refreshed?.brief).toBe(firstAction.brief)
    expect(now).toBeLessThan(followUpAt)
    expect(followUps).toEqual([])
    const attemptCount = () =>
      repository.read(
        (db) =>
          db
            .query<{ attempts: number }, [string]>(
              "SELECT attempts FROM runner_pr_review_actions WHERE id=?",
            )
            .get(firstAction.id)?.attempts,
      )
    const previousAttempts = attemptCount()
    f.sessions.get("owner")!.pendingForms = 1
    await tick(followUpAt)
    await tick(now + 60_000)
    expect(attemptCount()).toBe(previousAttempts)
    expect(followUps).toEqual([])
    expect(wakeReviewActionsAfterForm(repository, "other-architect", now)).toBe(false)
    f.sessions.get("owner")!.pendingForms = 0
    expect(wakeReviewActionsAfterForm(repository, "owner", now)).toBe(true)
    await tick()
    expect(followUps).toEqual([expect.objectContaining({ id: firstAction.id, followUp: true })])
    await tick(now + PROJECT_RECONCILIATION_INTERVAL_MS)
    expect(followUps).toHaveLength(1)
    const answers = [
      reply("review/1", "pass", "The summary describes the existing behavior."),
      reply("comment/90", "fix", "The parser now accepts that input."),
      reply("comment/93", "pass", "The retry is covered by the original change."),
      reply("inline/10", "fix", "Handled the empty value in the parser."),
      ...moreComments.map((comment) =>
        reply("comment/" + comment.id, "pass", "Covered by the parser fix."),
      ),
    ]
    expect(() =>
      acknowledgePrFeedback(repository, targetID, firstAction.id, response(answers.slice(1)), now),
    ).toThrow("review/1")
    expect(() =>
      acknowledgePrFeedback(
        repository,
        targetID,
        firstAction.id,
        response([...answers.slice(0, 3), { ...answers[3]!, replyURL: answers[0]!.replyURL }]),
        now,
      ),
    ).toThrow("own review thread")
    expect(() =>
      acknowledgePrFeedback(
        repository,
        targetID,
        firstAction.id,
        response(
          answers.map((a) =>
            a.itemID === "comment/93" ? { ...a, replyURL: answers[1]!.replyURL } : a,
          ),
        ),
        now,
      ),
    ).toThrow("Link the PR conversation answer")
    const firstResponse = response(feedbackResponses.parse(answers))
    expect(acknowledgePrFeedback(repository, targetID, firstAction.id, firstResponse, now)).toEqual(
      ["thread-1"],
    )
    const ackWatch = repository.read((db) =>
      db
        .query<{ snapshot: string }, [string]>(
          "SELECT snapshot FROM runner_pr_review_watches WHERE target_id=?",
        )
        .get(targetID),
    )
    expect(ackWatch).toBeTruthy()
    expect(Object.keys(JSON.parse(ackWatch!.snapshot).acknowledged)).toHaveLength(answers.length)
    expect(await service.tick()).toBe(1)
    expect(delivered).toHaveLength(2)

    expect(delivered.at(-1)?.kind).toBe("humanReviewReady")
    expect(
      nextDuty(
        "available",
        "architect",
        repository.read((db) => readTaskPrDeliveryIn(db, directory, targetID)),
      ),
    ).toMatchObject({ role: "user", action: "humanReviewReady" })
    await tick(now + 4 * 60_000)
    expect(delivered).toHaveLength(2)
    expect(judged).toHaveLength(0)
    setGlobalSetting(repository, "reviewDebounceSeconds", 12)
    setGlobalSetting(repository, "reviewPollSeconds", 90)
    remote = observation(
      reviewed,
      factsFor(reviewed, {
        checks: [
          passingBuild,
          {
            name: "Patch-review",
            status: "COMPLETED",
            conclusion: "SUCCESS",
            startedAt: null,
            completedAt: "2026-12-05T00:01:00Z",
            url: null,
          },
        ],
        reviews: [review(1, "patch-review", "COMMENTED", reviewed, longReview)],
        comments: [
          {
            ...visitorComment,
            body: "Edited question about this input",
            updatedAt: "2026-12-05T00:02:00Z",
          },
        ],
        threads: [
          {
            id: "thread-1",
            resolved: false,
            outdated: false,
            comments: [
              {
                id: 10,
                author: "patch-review",
                authorType: "Bot",
                body: "Updated summary",
                createdAt: "2026-12-05T00:01:00Z",
                updatedAt: "2026-12-05T00:02:00Z",
                commit: reviewed,
                path: "src/index.ts",
                line: 1,
                url: "https://github.com/acme/review/pull/73#discussion_r10",
              },
            ],
          },
        ],
      }),
    )
    row = await tick(now + 4 * 60_000)
    expect(delivered).toHaveLength(2)
    expect(row.nextWakeAt).toBe(now + 12_000)
    await tick(now + 12_000)
    expect(delivered).toHaveLength(3)
    expect(delivered[2]?.brief).toContain("visitor: Edited question about this input")
    remote.review!.threads[0]!.resolved = true
    await tick(now + 90_000)
    expect(delivered.at(-1)?.id).toBe(delivered[2]!.id)
    const idleAction = delivered[2]!
    const idleTurn = {
      state: "completed",
      inputID: reviewActionInputPrefix + idleAction.id,
    } as const
    const ownerSession = f.sessions.get("owner")!
    const otherSession = f.sessions.get("other-architect")!
    ownerSession.turn = idleTurn
    otherSession.turn = idleTurn
    const idleRuntime = new TaskRuntime(new RunnerStore(repository), f.host, "project", undefined, {
      prDeliveryHost: host,
      now: () => now,
    })
    try {
      expect(await idleRuntime.checkIdleSubmission(otherSession.id)).toBe(false)
      ownerSession.pendingForms = 1
      expect(await idleRuntime.checkIdleSubmission(ownerSession.id)).toBe(false)
      ownerSession.pendingForms = 0
      expect(await idleRuntime.checkIdleSubmission(ownerSession.id)).toBe(true)
      expect(await idleRuntime.checkIdleSubmission(ownerSession.id)).toBe(false)
      await tick()
      expect(followUps).toHaveLength(2)
      expect(followUps.at(-1)).toMatchObject({ id: idleAction.id, followUp: true })
      expect(await idleRuntime.checkIdleSubmission(ownerSession.id)).toBe(false)
    } finally {
      await idleRuntime.stop()
    }
    ownerSession.turn = undefined
    otherSession.turn = undefined
    acknowledgePrFeedback(
      repository,
      targetID,
      delivered[2]!.id,
      response([
        reply("comment/90", "fix", "Updated the parser for the edited case."),
        reply("inline/10", "pass", "The new summary matches the corrected behavior."),
      ]),
      now,
    )
    expect(
      repository.read((db) =>
        db.query("SELECT due_at FROM runner_pr_review_actions WHERE id=?").get(delivered[2]!.id),
      ),
    ).toEqual({ due_at: null })

    remote = observation(
      reviewed,
      factsFor(reviewed, {
        reviews: [review(1, "patch-review", "APPROVED", reviewed)],
        checks: [
          {
            name: "Patch-review",
            status: "COMPLETED",
            conclusion: "SUCCESS",
            startedAt: null,
            completedAt: "2026-12-05T00:01:00Z",
            url: null,
          },
          {
            name: "build",
            status: "COMPLETED",
            actionsJob: { jobID: "31", runID: "12", name: "build" },
            conclusion: "CANCELLED",
            startedAt: null,
            completedAt: "2026-12-05T00:03:00Z",
            url: null,
          },
        ],
      }),
    )
    remote.draft = true
    setProjectSetting(repository, key, "repositoryReview", {
      requiredHumanApprovals: 2,
      retryTestJobs: ["build"],
      draftChecks: ["build"],
    })
    row = await tick(now + 4 * 60_000)
    expect(row.nextWakeAt).toBeGreaterThan(now)
    expect(retries).toEqual(["31"])
    expect(delivered).toHaveLength(3)
    await service.stop()
    repository.close()
    repository = new TaskRepository(database, directory)
    service = start(repository)
    await tick(now + 90_000)
    expect(delivered).toHaveLength(3)
    const job = remote.review!.checks.find((c) => c.name === "build")!
    job.actionsJob = { name: "build", runID: "12", jobID: "32" }
    await tick(now + 90_000)
    expect(retries).toEqual(["31"])
    expect(delivered.at(-1)?.kind).toBe("checkFailed")
    const failedAction = delivered.at(-1)!
    expect(delivered.filter((action) => action.id === failedAction.id)).toHaveLength(1)

    remote = observation(
      reviewed,
      factsFor(reviewed, {
        reviews: [
          review(1, "patch-review", "APPROVED", reviewed),
          review(2, "alice", "APPROVED", reviewed),
        ],
        checks: [
          {
            name: "Patch-review",
            status: "COMPLETED",
            conclusion: "SUCCESS",
            startedAt: null,
            completedAt: "2026-12-05T00:01:00Z",
            url: null,
          },
          {
            name: "build",
            status: "COMPLETED",
            conclusion: "SUCCESS",
            startedAt: null,
            completedAt: "2026-12-05T00:04:00Z",
            url: null,
          },
        ],
      }),
    )
    row = await tick(now + 4 * 60_000)
    await tick(now + 4 * 60_000)
    expect(delivered.at(-1)?.kind).toBe("humanReviewReady")

    expect(judged).toHaveLength(0)
    const note = { ...visitorComment, id: 100, body: "thanks for fixing this" }
    remote.review!.comments = [note]
    await tick(now + 90_000)
    const beforeTriage = delivered.filter((a) => a.kind === "feedback").length
    interruptNextJudgment = true
    now += 12_000
    const interruptedTick = service.tick()
    await waitingForInterruptedJudgment
    await Promise.all([service.stop(), interruptedTick])
    const incompleteDecision = repository.read((db) =>
      db
        .query<{ decision: string; reason: string; scores: string | null }, []>(
          "SELECT decision,reason,scores FROM runner_pr_comment_decisions ORDER BY rowid DESC LIMIT 1",
        )
        .get(),
    )
    expect(incompleteDecision).toEqual({
      decision: "wake",
      reason: "interrupted",
      scores: null,
    })
    expect(judged).toHaveLength(1)
    expect(delivered.filter((a) => a.kind === "feedback")).toHaveLength(beforeTriage)
    const interruptedClaim = repository.read((db) =>
      db
        .query<{ attempts: number; due_at: number; lease_until: number }, []>(
          `SELECT a.attempts,a.due_at,a.lease_until
           FROM runner_pr_review_actions a
           JOIN runner_pr_comment_decisions d ON d.action_id=a.id
           WHERE d.reason='interrupted' ORDER BY d.rowid DESC LIMIT 1`,
        )
        .get(),
    )
    expect(interruptedClaim).toMatchObject({ attempts: 0, due_at: now })
    expect(interruptedClaim!.lease_until).toBeGreaterThan(now)
    // Simulate a saved partial classifier payload without changing the watch brief or item key.
    const actionID = () =>
      repository.read((db) => readReviewWatchIn(db, directory, targetID)!.actionID!)
    const interruptedID = actionID()
    repository.atomic((db) => {
      db.query(
        "UPDATE runner_pr_review_actions SET action_json=json_patch(action_json,?) WHERE id=?",
      ).run(
        JSON.stringify({
          bypassReason: "unresolved-thread",
          commentBatch: { comments: ["old excerpt"], context: ["old context"] },
        }),
        interruptedID,
      )
    })
    repository.close()
    repository = new TaskRepository(database, directory)
    service = start(repository)
    now = interruptedClaim!.lease_until
    await tick()
    expect(judged).toHaveLength(2)
    expect(judged[1]).toEqual(judged[0])
    expect(judged[1]!.comments[0]).toContain(note.body)
    await tick(now)
    expect(judged).toHaveLength(2)
    const revisedNote = { ...note, updatedAt: "2026-12-05T01:00:00Z" }
    remote.review!.comments = [revisedNote]
    await tick(now + 90_000)
    const started = Promise.withResolvers<CommentBatch>()
    const result = Promise.withResolvers<CommentScores>()
    deferJudgment = { started: started.resolve, result: result.promise }
    const judging = tick(now + 12_000)
    let refreshedID: string | undefined
    try {
      expect((await started.promise).comments[0]).toContain(note.body)
      refreshedID = actionID()
      const earlier = {
        ...visitorComment,
        authorType: "Bot" as const,
        createdAt: "2026-12-05T00:00:00Z",
      }
      remote.review!.comments = [
        earlier,
        { ...revisedNote, body: "Does this also fix the Android build?" },
      ]
      await service.reconcileTaskPR(targetID)
    } finally {
      result.resolve({ model: "test/jev", broad: 0.99 })
      await judging
    }
    expect(delivered.filter((a) => a.kind === "feedback")).toHaveLength(beforeTriage)
    await tick(now)
    expect(delivered.filter((a) => a.kind === "feedback")).toHaveLength(beforeTriage + 1)
    expect(delivered.at(-1)?.id).toBe(refreshedID)
    expect(delivered.at(-1)?.brief).toContain("Does this also fix the Android build?")
    expect(judged).toHaveLength(4)
    expect(judged.at(-1)).toEqual({
      comments: [`visitor: Does this also fix the Android build? ${prURL}#issuecomment-100`],
      context: ["visitor: Can we support this input?"],
    })
    const decisions = repository.read((db) =>
      db
        .query(
          "SELECT action_id AS id,decision,cutoff,brief FROM runner_pr_comment_decisions WHERE scores IS NOT NULL ORDER BY rowid",
        )
        .all(),
    )
    expect(decisions).toEqual([
      {
        id: interruptedID,
        decision: "skip",
        cutoff: 0.95,
        brief: expect.stringContaining(note.body),
      },
      { id: refreshedID, decision: "wake", cutoff: 0.95, brief: delivered.at(-1)!.brief },
    ])
    acknowledgePrFeedback(
      repository,
      targetID,
      delivered.at(-1)!.id,
      response([
        reply("comment/100", "fix", "Verified the Android build with the updated inputs."),
      ]),
      now,
    )

    remote = observation(
      reviewed,
      factsFor(reviewed, {
        decision: "APPROVED",
        reviews: [
          review(1, "patch-review", "APPROVED", reviewed),
          review(2, "alice", "APPROVED", reviewed),
          review(3, "bob", "APPROVED", reviewed),
        ],
        checks: [
          {
            name: "Patch-review",
            status: "COMPLETED",
            conclusion: "SUCCESS",
            startedAt: null,
            completedAt: "2026-12-05T00:01:00Z",
            url: null,
          },
          {
            name: "build",
            status: "COMPLETED",
            conclusion: "SUCCESS",
            startedAt: null,
            completedAt: "2026-12-05T00:04:00Z",
            url: null,
          },
        ],
      }),
    )
    f.sessions.get("owner")!.archived = true
    row = await tick(now + 4 * 60_000)
    await tick(now + 60_000)
    await tick(now + 60_000)
    expect(autoAttempts).toBe(3)
    const attention = await projectsOperations(repository, {
      sessionOf: async (id) => ({ id, agent: "architect", archived: false }),
      loaded: () => [directory],
    }).reviewAttention("owner")
    expect(attention).toMatchObject({
      ok: true,
      actions: [{ kind: "mergeReady", targetID, brief: expect.stringContaining("three attempts") }],
    })
    const pendingMergeID = actionID()
    const previousNoticeCount = f.notifications.length
    await service.stop()
    repository.close()
    repository = new TaskRepository(database, directory)
    service = start(repository)
    await tick(now + 60_000)
    expect(actionID()).toBe(pendingMergeID)
    expect(f.notifications).toHaveLength(previousNoticeCount)
    expect(
      new RunnerStore(repository).adoptPlanOwner(f.receipt.planID, "owner", "other-architect"),
    ).toBe(true)
    await tick(now + 60_000)
    expect(autoAttempts).toBe(3)
    expect(delivered.at(-1)).toMatchObject({ kind: "mergeReady", id: pendingMergeID })
    expect(f.notifications.slice(previousNoticeCount)).toEqual([
      expect.objectContaining({
        sessionID: "other-architect",
        id: "msg_lazers_review_" + pendingMergeID,
        resume: true,
      }),
    ])
    const beforeMergeActions = delivered.length
    row = await tick()
    expect(delivered).toHaveLength(beforeMergeActions)

    remote = observation(reviewed, factsFor(reviewed), "OPEN")
    remote = { ...remote, state: "CLOSED", mergedAt: null, mergeCommit: null }
    row = await tick(now + 4 * 60_000)
    expect(row.state).toBe("closed")
    expect(delivered).toHaveLength(beforeMergeActions)

    remote = observation(head("c"), factsFor(head("c"), { requestedUsers: ["patch-review"] }))
    row = await tick(now + 5 * 60_000)
    expect(row.state).toBe("reconcile")
    expect(delivered).toHaveLength(beforeMergeActions)

    acknowledgePrFeedback(repository, targetID, firstAction.id, firstResponse, now)
    const feedbackCount = delivered.filter((a) => a.kind === "feedback").length
    remote = observation(reviewed, factsFor(reviewed, { comments: [visitorComment] }))
    await service.reconcileTaskPR(targetID)
    await tick(now + 90_000)
    expect(delivered.filter((a) => a.kind === "feedback")).toHaveLength(feedbackCount)
    remote.review!.comments = [
      { ...visitorComment, updatedAt: "2026-12-06T00:00:00Z", body: "What about the retry?" },
    ]
    await tick(now + 90_000)
    await tick(now + 12_000)
    expect(delivered.filter((a) => a.kind === "feedback")).toHaveLength(feedbackCount + 1)

    remote = observation(reviewed, factsFor(reviewed), "MERGED")
    row = await service.reconcileTaskPR(targetID)
    expect(row.state).toBe("merged")
    expect(row.nextWakeAt).toBeNull()
    expect(wakes.length).toBeGreaterThan(0)
  } finally {
    await service.stop()
    repository.close()
  }
})
