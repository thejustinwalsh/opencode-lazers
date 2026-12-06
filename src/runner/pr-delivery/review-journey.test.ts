import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { projectsOperations } from "../../projects/rpc.ts"
import { registerProject } from "../../project-key.ts"
import { setProjectSetting, setGlobalSetting } from "../../projects/settings.ts"
import { TaskRepository } from "../../storage.ts"
import { CodeReviewIntegrationTargetStore } from "../../code-review/integrations/target-store.ts"
import { installPublication } from "../publication/store.ts"
import { PrDeliveryService } from "./service.ts"
import { acknowledgePrFeedback, type PrReviewAction } from "./review-watch.ts"
import { installPrDelivery, type PrDeliveryObservation } from "./store.ts"
import type { GithubReviewFacts } from "./github-review.ts"
import type { PrDeliveryHost } from "./host.ts"

const head = (digit: string) => digit.repeat(40)

function factsFor(revision: string, overrides: Partial<GithubReviewFacts> = {}): GithubReviewFacts {
  return {
    head: revision,
    authorLogin: "owner",
    decision: null,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    autoMergeAllowed: true,
    autoMergeEnabled: false,
    requestedUsers: [],
    requestedTeams: [],
    requestedBots: [],
    reviews: [],
    threads: [],
    comments: [],
    checks: [],
    complete: true,
    ...overrides,
  }
}

function review(id: number, author: string, state: string, revision: string, body = "") {
  return {
    id,
    author,
    authorType: author === "patch-review" ? ("Bot" as const) : ("User" as const),
    state,
    body,
    submittedAt: "2026-12-05T00:00:00Z",
    updatedAt: "2026-12-05T00:00:00Z",
    commit: revision,
  }
}

function observation(
  revision: string,
  reviewFacts: GithubReviewFacts,
  state: "OPEN" | "MERGED" = "OPEN",
): PrDeliveryObservation {
  return {
    repository: "github.com/acme/review",
    pullRequestNumber: 73,
    pullRequestURL: "https://github.com/acme/review/pull/73",
    branch: "feature/review",
    head: revision,
    base: "main",
    baseRevision: head("b"),
    defaultBranch: "main",
    state,
    draft: false,
    mergedAt: state === "MERGED" ? "2026-12-05T01:00:00Z" : null,
    mergeCommit: state === "MERGED" ? head("e") : null,
    stackStatus: "standalone",
    authoritative: true,
    review: reviewFacts,
  }
}

test("PR Watch survives restart, delivers each current action once, and closes after merge", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lazers-review-journey-"))
  const database = join(directory, "tasks.sqlite")
  const targetID = crypto.randomUUID()
  const taskID = crypto.randomUUID()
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
  const delivered: PrReviewAction[] = []
  const wakes: number[] = []
  const retries: string[] = []
  const host: PrDeliveryHost = {
    async retryTestJob(_input, _head, job) {
      retries.push(job.jobID)
    },
    async observePullRequest(input) {
      expect(input.pullRequestNumber).toBe(73)
      return remote
    },
  }
  let autoAttempts = 0
  let holdNotification = true
  const judged: string[][] = []
  const start = (repository: TaskRepository) =>
    new PrDeliveryService({
      repository,
      directory,
      host,
      now: () => now,
      wake: (delay) => wakes.push(delay),
      commentJudge: async (batch) => {
        judged.push(batch.comments)
        return {
          model: "test/jev",
          broad: batch.comments.some((text) => text.includes("thanks")) ? 0.95 : 0.949,
        }
      },
      onReviewAction: async () => {
        autoAttempts++
        throw Error("Merge queue unavailable")
      },
      deliverReviewAction: async (action) => {
        if (action.kind === "mergeReady" && holdNotification) return "retry"
        delivered.push(action)
        return "delivered"
      },
    })
  let repository = new TaskRepository(database, directory)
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
    return service.store.read(directory, targetID)!
  }
  try {
    let row = await tick()
    expect(row.state).toBe("standalone")
    expect(delivered).toHaveLength(0)

    expect(row.nextWakeAt).toBeGreaterThan(now)

    await service.stop()
    repository.close()
    repository = new TaskRepository(database, directory)
    service = start(repository)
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
    expect(delivered).toHaveLength(0)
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
        reviews: [review(1, "patch-review", "COMMENTED", reviewed, "Summary is neutral")],
        comments: [
          visitorComment,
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
    expect(delivered).toHaveLength(0)
    expect(row.nextWakeAt).toBe(now + 60_000)
    await tick(now + 59_999)
    expect(delivered).toHaveLength(0)
    remote.review!.comments.push({ ...visitorComment, id: 93, body: "One more question" })
    await tick(now + 1)
    expect(delivered).toHaveLength(0)
    await service.stop()
    repository.close()
    repository = new TaskRepository(database, directory)
    service = start(repository)
    await tick(now + 59_999)
    expect(delivered).toHaveLength(0)
    await tick(now + 1)
    expect(delivered).toHaveLength(1)
    expect(delivered[0]?.kind).toBe("feedback")
    const firstAction = delivered[0]!
    expect(firstAction.brief).toContain("visitor: Can we support this input?")
    expect(firstAction.brief).toContain("One more question")
    expect(firstAction.brief).toContain("owner: Can we support this input?")
    expect(firstAction.brief).not.toContain("unrelated-automation")
    acknowledgePrFeedback(
      repository,
      targetID,
      firstAction.id,
      "Replied to the summary in thread-1 and retained the reviewed head.",
      now,
    )
    const ackWatch = repository.read((db) =>
      db
        .query<{ snapshot: string }, [string]>(
          "SELECT snapshot FROM runner_pr_review_watches WHERE target_id=?",
        )
        .get(targetID),
    )
    expect(ackWatch).toBeTruthy()
    expect(Object.keys(JSON.parse(ackWatch!.snapshot).acknowledged)).toHaveLength(5)
    expect(await service.tick()).toBe(1)
    expect(delivered).toHaveLength(2)

    expect(delivered.at(-1)?.kind).toBe("humanReviewReady")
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
        reviews: [review(1, "patch-review", "COMMENTED", reviewed, "Summary is neutral")],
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
    acknowledgePrFeedback(
      repository,
      targetID,
      delivered[2]!.id,
      "Replied to the edited thread and recorded the requested change.",
      now,
    )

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
            conclusion: "FAILURE",
            startedAt: null,
            completedAt: "2026-12-05T00:03:00Z",
            url: null,
          },
        ],
      }),
    )
    row = await tick(now + 4 * 60_000)
    expect(row.nextWakeAt).toBe(now + 90_000)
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
    expect(delivered.at(-1)?.kind).toBe("humanReviewReady")

    expect(judged).toHaveLength(0)
    const note = { ...visitorComment, id: 100, body: "thanks for fixing this" }
    remote.review!.comments = [note]
    await tick(now + 90_000)
    const beforeTriage = delivered.filter((a) => a.kind === "feedback").length
    await tick(now + 12_000)
    expect(judged).toHaveLength(1)
    expect(delivered.filter((a) => a.kind === "feedback")).toHaveLength(beforeTriage)
    await service.stop()
    repository.close()
    repository = new TaskRepository(database, directory)
    service = start(repository)
    await tick()
    expect(judged).toHaveLength(1)
    remote.review!.comments = [
      { ...note, body: "Does this also fix the Android build?", updatedAt: "2026-12-05T01:00:00Z" },
    ]
    await tick(now + 90_000)
    await tick(now + 12_000)
    expect(delivered.filter((a) => a.kind === "feedback")).toHaveLength(beforeTriage + 1)
    expect(judged).toHaveLength(2)
    const decisions = repository.read((db) =>
      db
        .query(
          "SELECT decision,cutoff FROM runner_pr_comment_decisions WHERE scores IS NOT NULL ORDER BY rowid",
        )
        .all(),
    )
    expect(decisions).toEqual([
      { decision: "skip", cutoff: 0.95 },
      { decision: "wake", cutoff: 0.95 },
    ])
    acknowledgePrFeedback(
      repository,
      targetID,
      delivered.at(-1)!.id,
      "Verified the Android build and replied.",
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
    holdNotification = false
    await tick(now + 60_000)
    expect(autoAttempts).toBe(3)
    expect(delivered.at(-1)?.kind).toBe("mergeReady")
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

    acknowledgePrFeedback(
      repository,
      targetID,
      firstAction.id,
      "Pushed the reviewed correction and replied on GitHub.",
      now,
    )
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
    expect(wakes.length).toBeGreaterThan(0)
  } finally {
    await service.stop()
    repository.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
