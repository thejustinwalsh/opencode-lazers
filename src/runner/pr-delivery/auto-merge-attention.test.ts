import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { TaskRepository } from "../../storage.ts"
import { installPrDelivery, PrDeliveryStore, type PrDeliveryObservation } from "./store.ts"
import type { GithubReviewFacts } from "./github-review.ts"
import {
  acceptAutoMergeSubmission,
  cancelAutoMergeSubmissionIn,
  installAutoMergeAttentionSchema,
  ownsAutoMergeSubmission,
  recordAutoMergeAttempt,
  type AutoMergeSubmission,
} from "./auto-merge-attention.ts"

const repositoryName = "github.com/acme/project"
const pullRequestURL = "https://github.com/acme/project/pull/8"

function ledgerFixture() {
  const root = mkdtempSync(join(tmpdir(), "lazers-auto-merge-ledger-"))
  const repository = new TaskRepository(join(root, "tasks.sqlite"), "/project")
  const targetID = crypto.randomUUID()
  const taskID = crypto.randomUUID()
  const head = "d".repeat(40)
  const base = "e".repeat(40)
  installPrDelivery(repository)
  repository.atomic((db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS code_review_integration_targets(
      project_directory TEXT NOT NULL,target_id TEXT NOT NULL,project_id TEXT NOT NULL,
      branch TEXT NOT NULL,base_branch TEXT NOT NULL,base_revision TEXT NOT NULL,
      remote_name TEXT,repository TEXT,landing_task_id TEXT,merge_policy TEXT,stack_policy TEXT,
      review_policy_json TEXT,pull_request_json TEXT,observed_head TEXT NOT NULL,
      created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
      PRIMARY KEY(project_directory,target_id));
      CREATE TABLE IF NOT EXISTS code_review_integration_target_tasks(
        project_directory TEXT,target_id TEXT,task_id TEXT,ordinal INTEGER
      );
    `)
    db.query(
      `INSERT INTO code_review_integration_targets VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      "/project",
      targetID,
      "project",
      "feat/standalone",
      "main",
      base,
      "github",
      repositoryName,
      taskID,
      "auto",
      "independent",
      null,
      JSON.stringify({ id: "PR_8", number: 8, url: pullRequestURL, title: null }),
      head,
      1,
      1,
    )
    db.query("INSERT INTO code_review_integration_target_tasks VALUES(?,?,?,?)").run(
      "/project",
      targetID,
      taskID,
      0,
    )
    db.query(
      "INSERT INTO runner_pr_review_watches(project_directory,target_id,snapshot) VALUES(?,?,?)",
    ).run(
      "/project",
      targetID,
      JSON.stringify({
        state: "mergeReady",
        head,
        base: "main",
        baseRevision: base,
        observedAt: 1,
        openedAt: 1,
        brief: "ready",
        actionID: "ledger-action",
        actionKey: JSON.stringify([head, base, "mergeReady", null]),
        acknowledged: {},
        items: {},
        reviewers: [],
      }),
    )
  })
  const delivery = new PrDeliveryStore(repository)
  delivery.bind({
    projectDirectory: "/project",
    taskID,
    targetID,
    remote: "github",
    repository: repositoryName,
    pullRequestID: "PR_8",
    pullRequestNumber: 8,
    pullRequestURL,
    branch: "feat/standalone",
    baseBranch: "main",
    baseRevision: base,
    reviewedHead: head,
  })
  const submission: AutoMergeSubmission = {
    actionID: "ledger-action",
    taskID,
    targetID,
    repository: repositoryName,
    pullRequestNumber: 8,
    head,
  }
  return {
    repository,
    targetID,
    taskID,
    head,
    base,
    submission,
    delivery,
    cleanup: () => {
      repository.close()
      rmSync(root, { recursive: true, force: true })
    },
  }
}

function openRemote(
  f: ReturnType<typeof ledgerFixture>,
  review?: GithubReviewFacts,
): PrDeliveryObservation {
  return {
    repository: repositoryName,
    pullRequestNumber: 8,
    pullRequestURL,
    branch: "feat/standalone",
    head: f.head,
    base: "main",
    baseRevision: f.base,
    state: "OPEN",
    draft: false,
    mergedAt: null,
    authoritative: true,
    stackStatus: "standalone",
    ...(review && { review }),
  }
}

function mergedRemote(
  f: ReturnType<typeof ledgerFixture>,
  mergedAt: string,
  head = f.head,
): PrDeliveryObservation {
  const mergeCommit = "f".repeat(40)
  return {
    repository: repositoryName,
    pullRequestNumber: 8,
    pullRequestURL,
    branch: "feat/standalone",
    head,
    base: "main",
    baseRevision: f.base,
    state: "MERGED",
    draft: false,
    mergedAt,
    mergeCommit,
    containment: {
      status: "checked",
      contained: true,
      compareStatus: "ahead",
      aheadBy: 1,
      behindBy: 0,
      mergeCommit,
      defaultBranch: "main",
      destinationBranch: "main",
    },
    authoritative: true,
    stackStatus: "standalone",
  }
}

function submissionState(f: ReturnType<typeof ledgerFixture>): string | null {
  return (
    f.repository.read((db) =>
      db
        .query<{ state: string }, [string, string]>(
          `SELECT submission_state AS state FROM runner_pr_auto_merge_submissions
           WHERE project_directory=? AND target_id=?`,
        )
        .get("/project", f.targetID),
    )?.state ?? null
  )
}

function completionCount(f: ReturnType<typeof ledgerFixture>): number {
  return f.repository.read(
    (db) =>
      db
        .query<{ count: number }, [string]>(
          "SELECT count(*) AS count FROM runner_pr_auto_merge_completions WHERE project_directory=?",
        )
        .get("/project")!.count,
  )
}

function reviewFacts(
  f: ReturnType<typeof ledgerFixture>,
  overrides: Partial<GithubReviewFacts> = {},
): GithubReviewFacts {
  return {
    head: f.head,
    authorLogin: null,
    decision: "APPROVED",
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

test("a merged pull request without a LAZERS submission record is never attributed", () => {
  const f = ledgerFixture()
  try {
    expect(f.delivery.observe("/project", f.targetID, openRemote(f)).state).toBe("standalone")
    expect(
      f.delivery.observe("/project", f.targetID, mergedRemote(f, "2026-12-08T15:00:00Z")).state,
    ).toBe("merged")
    expect(submissionState(f)).toBeNull()
    expect(completionCount(f)).toBe(0)
  } finally {
    f.cleanup()
  }
})

test("a merge on a head LAZERS did not submit is never confirmed", () => {
  const f = ledgerFixture()
  try {
    expect(recordAutoMergeAttempt(f.repository, f.submission)).toBe(true)
    expect(acceptAutoMergeSubmission(f.repository, f.submission, "merge")).toBe(true)
    expect(submissionState(f)).toBe("submitted")
    // The branch advanced to a new head that LAZERS never submitted.
    const advanced = "a".repeat(40)
    f.repository.atomic((db) =>
      db
        .query("UPDATE code_review_integration_targets SET observed_head=? WHERE target_id=?")
        .run(advanced, f.targetID),
    )
    f.delivery.bind({
      projectDirectory: "/project",
      taskID: f.taskID,
      targetID: f.targetID,
      remote: "github",
      repository: repositoryName,
      pullRequestID: "PR_8",
      pullRequestNumber: 8,
      pullRequestURL,
      branch: "feat/standalone",
      baseBranch: "main",
      baseRevision: f.base,
      reviewedHead: advanced,
    })
    expect(
      f.delivery.observe("/project", f.targetID, {
        ...openRemote(f),
        head: advanced,
      }).state,
    ).toBe("standalone")
    expect(
      f.delivery.observe("/project", f.targetID, mergedRemote(f, "2026-12-08T15:00:00Z", advanced))
        .state,
    ).toBe("merged")
    expect(submissionState(f)).toBe("submitted")
    expect(completionCount(f)).toBe(0)
  } finally {
    f.cleanup()
  }
})

test("a cancelled submission is never confirmed by a later merge", () => {
  const f = ledgerFixture()
  try {
    expect(recordAutoMergeAttempt(f.repository, f.submission)).toBe(true)
    f.repository.atomic((db) => cancelAutoMergeSubmissionIn(db, "/project", f.targetID, f.head))
    expect(submissionState(f)).toBe("cancelled")
    expect(
      f.delivery.observe("/project", f.targetID, mergedRemote(f, "2026-12-08T15:00:00Z")).state,
    ).toBe("merged")
    expect(submissionState(f)).toBe("cancelled")
    expect(completionCount(f)).toBe(0)
  } finally {
    f.cleanup()
  }
})

test("an invalid merge timestamp never confirms even a mutation receipt", () => {
  const f = ledgerFixture()
  try {
    expect(recordAutoMergeAttempt(f.repository, f.submission)).toBe(true)
    expect(acceptAutoMergeSubmission(f.repository, f.submission, "merge")).toBe(true)
    expect(
      f.delivery.observe("/project", f.targetID, mergedRemote(f, "not a timestamp")).state,
    ).toBe("merged")
    expect(submissionState(f)).toBe("submitted")
    expect(completionCount(f)).toBe(0)
  } finally {
    f.cleanup()
  }
})

test("a LAZERS submission confirmed by GitHub's merged state records the completion", () => {
  const f = ledgerFixture()
  try {
    expect(recordAutoMergeAttempt(f.repository, f.submission)).toBe(true)
    expect(acceptAutoMergeSubmission(f.repository, f.submission, "merge")).toBe(true)
    expect(
      f.delivery.observe("/project", f.targetID, mergedRemote(f, "2026-12-08T15:00:00Z")).state,
    ).toBe("merged")
    expect(submissionState(f)).toBe("submitted")
    expect(completionCount(f)).toBe(1)
    const row = f.repository.read((db) =>
      db
        .query<
          { confirmed_at: number | null; merged_at: string | null; merge_commit: string | null },
          [string, string]
        >(
          `SELECT confirmed_at,merged_at,merge_commit FROM runner_pr_auto_merge_submissions
           WHERE project_directory=? AND target_id=?`,
        )
        .get("/project", f.targetID)!,
    )
    expect(row.confirmed_at).not.toBeNull()
    expect(row.merged_at).toBe("2026-12-08T15:00:00Z")
    expect(row.merge_commit).toBe("f".repeat(40))
    // A second merged observation never records the completion twice.
    expect(
      f.delivery.observe("/project", f.targetID, {
        ...mergedRemote(f, "2026-12-08T15:00:00Z"),
        nextWakeAt: null,
      }).state,
    ).toBe("merged")
    expect(completionCount(f)).toBe(1)
  } finally {
    f.cleanup()
  }
})

test("even an acknowledged deferred request cannot claim an exact-head foreign merge between polls", () => {
  const f = ledgerFixture()
  try {
    expect(
      recordAutoMergeAttempt(f.repository, f.submission, Date.parse("2026-01-01T00:00:00Z")),
    ).toBe(true)
    expect(acceptAutoMergeSubmission(f.repository, f.submission, "deferred")).toBe(true)
    // GitHub enabled, disabled and then another actor merged; no OPEN
    // observation intervened. The same-head landing doesn't link the actions.
    expect(
      f.delivery.observe("/project", f.targetID, mergedRemote(f, "2026-01-01T00:00:01Z")).state,
    ).toBe("merged")
    expect(submissionState(f)).toBe("submitted")
    expect(completionCount(f)).toBe(0)
  } finally {
    f.cleanup()
  }
})

test("two new enable-disable cycles return control while the saved anchor is still visible", () => {
  const f = ledgerFixture()
  try {
    const now = Date.parse("2026-01-01T00:00:00Z")
    const enabledAt = "2026-01-01T00:00:01Z"
    expect(
      recordAutoMergeAttempt(f.repository, f.submission, now, {
        githubFenceAt: now,
        eventID: "baseline",
      }),
    ).toBe(true)
    expect(acceptAutoMergeSubmission(f.repository, f.submission, "deferred")).toBe(true)
    f.repository.atomic((db) =>
      db
        .query(
          "INSERT INTO runner_pr_review_actions(id,project_directory,target_id,action_json,disposition) VALUES(?,?,?,?, 'submitted')",
        )
        .run(f.submission.actionID, "/project", f.targetID, "{}"),
    )
    const observe = (facts: Partial<GithubReviewFacts>) =>
      f.delivery.observe("/project", f.targetID, openRemote(f, reviewFacts(f, facts)))
    observe({ autoMergeEnabled: false })
    expect(submissionState(f)).toBe("submitted")
    const cycles = (
      createdAt: string,
      anchor = "baseline",
      secondEnable = "enabled-again",
    ): NonNullable<GithubReviewFacts["autoMergeTimeline"]> => ({
      hasPreviousPage: true,
      events: [
        { id: anchor, kind: "disabled", createdAt: "2025-12-31T23:59:59Z" },
        { id: "enabled", kind: "enabled", createdAt: enabledAt },
        { id: "disabled", kind: "disabled", createdAt },
        { id: secondEnable, kind: "enabled", createdAt: "2026-01-01T00:00:03Z" },
        { id: "disabled-again", kind: "disabled", createdAt: "2026-01-01T00:00:04Z" },
      ],
    })
    for (const timeline of [
      cycles("invalid"),
      cycles(enabledAt),
      cycles("2026-01-01T00:00:01.500Z"),
      cycles("2026-01-01T00:00:00Z"),
      cycles("2026-01-01T00:00:02Z", "other"),
      cycles("2026-01-01T00:00:02Z", "baseline", "enabled"),
    ]) {
      observe({ autoMergeEnabled: false, autoMergeTimeline: timeline })
      expect(submissionState(f)).toBe("submitted")
    }
    const timeline = cycles("2026-01-01T00:00:02Z")
    observe({ autoMergeEnabled: true, autoMergeTimeline: timeline })
    expect(submissionState(f)).toBe("submitted")
    observe({ autoMergeEnabled: false, autoMergeTimeline: timeline })
    expect(submissionState(f)).toBe("disabled")
    expect(recordAutoMergeAttempt(f.repository, f.submission)).toBe(false)
    expect(
      f.repository.read((db) =>
        db
          .query("SELECT disposition,due_at FROM runner_pr_review_actions WHERE id=?")
          .get(f.submission.actionID),
      ),
    ).toEqual({ disposition: "manual", due_at: expect.any(Number) })
    expect(
      f.delivery.observe("/project", f.targetID, mergedRemote(f, "2026-01-01T00:00:05Z")).state,
    ).toBe("merged")
    expect(completionCount(f)).toBe(0)
  } finally {
    f.cleanup()
  }
})

test("the submission ledger refuses duplicate, stale and foreign submissions", () => {
  const f = ledgerFixture()
  try {
    const foreign: AutoMergeSubmission = { ...f.submission, actionID: "foreign-action" }
    expect(recordAutoMergeAttempt(f.repository, f.submission)).toBe(true)
    // A bare attempt under a different action is not re-recorded.
    expect(recordAutoMergeAttempt(f.repository, foreign)).toBe(false)
    // Ownership requires an acknowledged submission, not a bare attempt.
    expect(ownsAutoMergeSubmission(f.repository, f.submission)).toBe(false)
    // A foreign action cannot acknowledge the record.
    expect(acceptAutoMergeSubmission(f.repository, foreign, "merge")).toBe(false)
    expect(acceptAutoMergeSubmission(f.repository, f.submission, "merge")).toBe(true)
    expect(ownsAutoMergeSubmission(f.repository, f.submission)).toBe(true)
    // An acknowledged submission is not re-issued.
    expect(recordAutoMergeAttempt(f.repository, f.submission)).toBe(false)
    expect(
      f.delivery.observe("/project", f.targetID, mergedRemote(f, "2026-12-08T15:00:00Z")).state,
    ).toBe("merged")
    // A confirmed submission is never re-issued either.
    expect(recordAutoMergeAttempt(f.repository, f.submission)).toBe(false)
    // A cancelled submission may be re-attempted.
    const reopened = ledgerFixture()
    try {
      expect(recordAutoMergeAttempt(reopened.repository, reopened.submission)).toBe(true)
      reopened.repository.atomic((db) =>
        cancelAutoMergeSubmissionIn(db, "/project", reopened.targetID, reopened.head),
      )
      expect(recordAutoMergeAttempt(reopened.repository, reopened.submission)).toBe(true)
      expect(submissionState(reopened)).toBe("attempted")
    } finally {
      reopened.cleanup()
    }
  } finally {
    f.cleanup()
  }
})

test.each([
  [9, "submitted"],
  [9, "cancelled"],
  [10, "submitted"],
  [10, "cancelled"],
] as const)(
  "generation %i holds legacy %s submissions without rewriting completion history",
  (generation, legacyState) => {
    const f = ledgerFixture()
    try {
      expect(recordAutoMergeAttempt(f.repository, f.submission)).toBe(true)
      f.repository.atomic((db) => {
        db.exec(`ALTER TABLE runner_pr_auto_merge_submissions DROP COLUMN receipt_kind;
               ALTER TABLE runner_pr_auto_merge_submissions DROP COLUMN baseline_event_id;`)
        db.query("UPDATE runner_pr_auto_merge_submissions SET submission_state=?").run(legacyState)
        if (generation === 9)
          db.exec("ALTER TABLE runner_pr_auto_merge_submissions DROP COLUMN github_fence_at")
        else
          db.exec(
            "ALTER TABLE runner_pr_auto_merge_submissions ADD COLUMN deferred INTEGER NOT NULL DEFAULT 0",
          )
        db.query(
          "INSERT INTO runner_pr_auto_merge_completions(project_directory,action_id,action_json,created_at) VALUES(?,?,?,?)",
        ).run("/project", "earlier-action", "{}", 1)
        installAutoMergeAttentionSchema(db)
        installAutoMergeAttentionSchema(db)
      })
      // A stale negative or transport failure could have cancelled a live
      // request in the old ledger. Upgrading must not make it retryable.
      expect(recordAutoMergeAttempt(f.repository, f.submission)).toBe(false)
      expect(
        f.delivery.observe("/project", f.targetID, mergedRemote(f, "2026-12-08T15:00:00Z")).state,
      ).toBe("merged")
      expect(completionCount(f)).toBe(1)
    } finally {
      f.cleanup()
    }
  },
)

test("a live acknowledgement reopens a cancelled same-action record", () => {
  const f = ledgerFixture()
  try {
    expect(recordAutoMergeAttempt(f.repository, f.submission)).toBe(true)
    f.repository.atomic((db) => cancelAutoMergeSubmissionIn(db, "/project", f.targetID, f.head))
    expect(submissionState(f)).toBe("cancelled")
    // A foreign action's acknowledgement still cannot reopen the record.
    const foreign: AutoMergeSubmission = { ...f.submission, actionID: "foreign-action" }
    expect(acceptAutoMergeSubmission(f.repository, foreign, "merge")).toBe(false)
    expect(submissionState(f)).toBe("cancelled")
    // The same action's live acknowledgement reopens its own cancelled record.
    expect(acceptAutoMergeSubmission(f.repository, f.submission, "merge")).toBe(true)
    expect(submissionState(f)).toBe("submitted")
  } finally {
    f.cleanup()
  }
})
