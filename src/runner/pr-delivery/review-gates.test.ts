import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TaskRepository } from "../../storage.ts"
import { PrDeliveryStore, installPrDelivery } from "./store.ts"
import {
  clearReviewWatchIn,
  markReviewEnrollmentIn,
  observeReviewWatchIn,
  readReviewWatchIn,
} from "./review-watch.ts"
import { reviewMentionBody } from "./review-enrollment.ts"
import { registerProject } from "../../project-key.ts"
import { globalSettings, setProjectSetting } from "../../projects/settings.ts"
import type { GithubReviewFacts } from "./github-review.ts"
import { factsFor, head, observation, review } from "./review.fixture.ts"

test("merge readiness requires every gate on the same remote comparison", () => {
  const project = mkdtempSync(join(tmpdir(), "lazers-review-gates-")),
    target = "target",
    revision = head("a")
  const repo = new TaskRepository(join(project, "tasks.sqlite"), project)
  try {
    installPrDelivery(repo)
    const store = new PrDeliveryStore(repo)
    store.bind({
      projectDirectory: project,
      taskID: "task",
      targetID: target,
      remote: "github",
      repository: "github.com/acme/review",
      pullRequestID: "PR_73",
      pullRequestURL: "https://github.com/acme/review/pull/73",
      pullRequestNumber: 73,
      branch: "feature/review",
      baseBranch: "main",
      baseRevision: head("b"),
      reviewedHead: revision,
    })
    const remote = observation(revision, factsFor(revision))
    const row = store.observe(project, target, remote)
    const policy = { requiredReviewers: [], requiredHumanApprovals: 2, requiredChecks: ["build"] }
    const alice = review(1, "alice", "APPROVED", revision)
    const bob = review(2, "bob", "APPROVED", revision)
    const votes = {
      approved: [alice, bob],
      duplicate: [alice, { ...alice, id: 2 }],
      stale: [alice, { ...bob, commit: head("c") }],
      dismissed: [alice, bob, review(3, "bob", "DISMISSED", revision)],
      bot: [alice, { ...bob, authorType: "Bot" as const }],
      opener: [alice, { ...bob, author: "owner" }],
    }
    const check = {
      name: "build",
      status: "COMPLETED",
      conclusion: "SUCCESS",
      startedAt: null,
      completedAt: null,
      url: null,
    }
    const checks = {
      passing: [check],
      missing: [],
      pending: [{ ...check, status: "IN_PROGRESS", conclusion: null }],
      failed: [{ ...check, conclusion: "FAILURE" }],
    }
    const comparisons: Record<string, Partial<GithubReviewFacts>> = {
      current: {},
      oldHead: { head: head("c") },
      partial: { complete: false },
      conflict: { mergeable: "CONFLICTING" },
      blocked: { mergeStateStatus: "BLOCKED" },
      requested: { decision: "REVIEW_REQUIRED" },
      openThread: { threads: [{ id: "t", resolved: false, outdated: false, comments: [] }] },
    }
    let now = 1
    repo.atomic((db) => {
      observeReviewWatchIn(db, row, undefined, policy, now)
      for (const [vote, reviews] of Object.entries(votes))
        for (const [job, currentChecks] of Object.entries(checks))
          for (const [comparison, overrides] of Object.entries(comparisons)) {
            now += 600_000
            const facts = factsFor(revision, { ...overrides, reviews, checks: currentChecks })
            observeReviewWatchIn(db, row, facts, policy, now)
            const ready = vote === "approved" && job === "passing" && comparison === "current"
            const label = [vote, job, comparison].join("/")
            expect(readReviewWatchIn(db, project, target)?.state === "mergeReady", label).toBe(
              ready,
            )
            const queued = db
              .query(
                "SELECT 1 FROM runner_pr_review_actions WHERE target_id=? AND json_extract(action_json,'$.kind')='mergeReady'",
              )
              .get(target)
            expect(Boolean(queued), label).toBe(ready)
          }
    })
    const rewritten = head("d")
    const survivor = {
      ...row,
      reviewedHead: rewritten,
      currentHead: rewritten,
      currentBaseRevision: head("e"),
    }
    const appPolicy = { ...policy, requiredHumanApprovals: 0, reviewApps: ["pullfrog"] }
    const oldReview = review(4, "pullfrog[bot]", "COMMENTED", revision)
    repo.atomic((db) => {
      const stale = factsFor(rewritten, { reviews: [oldReview], checks: [check] })
      observeReviewWatchIn(db, survivor, stale, appPolicy, now)
      observeReviewWatchIn(db, survivor, stale, appPolicy, now + 600_000)
      observeReviewWatchIn(db, survivor, stale, appPolicy, now + 600_001)
      expect(readReviewWatchIn(db, project, target)).toMatchObject({
        state: "reviewSetup",
        head: rewritten,
        brief: expect.stringContaining("request a fresh review from pullfrog"),
      })
      expect(
        db
          .query(
            "SELECT action_json FROM runner_pr_review_actions WHERE target_id=? AND disposition IS NULL AND json_extract(action_json,'$.kind')='reviewSetup' AND json_extract(action_json,'$.head')=?",
          )
          .all(target, rewritten),
      ).toHaveLength(1)
      const fresh = factsFor(rewritten, {
        checks: [check],
        reviews: [oldReview, review(5, "pullfrog[bot]", "COMMENTED", rewritten)],
      })
      observeReviewWatchIn(db, survivor, fresh, appPolicy, now + 600_001)
      expect(readReviewWatchIn(db, project, target)).toMatchObject({
        state: "mergeReady",
        head: rewritten,
      })
    })
  } finally {
    repo.close()
    rmSync(project, { recursive: true, force: true })
  }
})

test("review mentions require readiness, current facts and an unrequested app across poll combinations", async () => {
  const project = mkdtempSync(join(tmpdir(), "lazers-mention-properties-"))
  const target = "target"
  const revision = head("a")
  const old = head("c")
  const app = "constructor"
  const repo = new TaskRepository(join(project, "tasks.sqlite"), project)
  try {
    const { key } = await registerProject(repo, {
      directory: project,
      opencodeProjectID: "project",
    })
    installPrDelivery(repo)
    const store = new PrDeliveryStore(repo)
    const remote = observation(revision, factsFor(revision))
    store.bind({
      projectDirectory: project,
      taskID: "task",
      targetID: target,
      remote: "github",
      repository: remote.repository,
      pullRequestID: "PR_73",
      pullRequestURL: remote.pullRequestURL!,
      pullRequestNumber: remote.pullRequestNumber,
      branch: remote.branch!,
      baseBranch: remote.base!,
      baseRevision: remote.baseRevision!,
      reviewedHead: revision,
    })
    const row = store.observe(project, target, remote)
    const timing = {
      ...globalSettings(repo),
      reviewDiscoverySeconds: 2,
      reviewMissingGraceSeconds: 3,
    }
    const initialTime = 1_000
    const comment = {
      id: 37,
      author: "git-service",
      authorType: "User" as const,
      createdAt: new Date(initialTime).toISOString(),
      updatedAt: null,
      commit: null,
      path: null,
      line: null,
      url: null,
    }
    const activity: Record<string, { facts?: Partial<GithubReviewFacts>; needsMention: boolean }> =
      {
        absent: { needsMention: true },
        staleReview: {
          facts: { reviews: [review(1, app + "[bot]", "COMMENTED", old)] },
          needsMention: true,
        },
        currentReview: {
          facts: { reviews: [review(1, app + "[bot]", "COMMENTED", revision)] },
          needsMention: false,
        },
        requested: { facts: { requestedBots: [app + "[bot]"] }, needsMention: false },
        running: {
          facts: {
            checks: [
              {
                name: app,
                status: "IN_PROGRESS",
                conclusion: null,
                startedAt: null,
                completedAt: null,
                url: null,
              },
            ],
          },
          needsMention: false,
        },
        currentComment: {
          facts: { comments: [{ ...comment, body: reviewMentionBody(app, revision) }] },
          needsMention: false,
        },
        oldComment: {
          facts: { comments: [{ ...comment, body: reviewMentionBody(app, old) }] },
          needsMention: true,
        },
        acknowledged: { needsMention: false },
      }
    const candidates = {
      ready: { row, facts: {} },
      draft: { row: { ...row, observation: { ...remote, draft: true } }, facts: {} },
      unreviewed: { row: { ...row, reviewedHead: old }, facts: {} },
      partial: { row, facts: { complete: false } },
      staleFacts: { row, facts: { head: old } },
    }
    for (const enabled of [false, true]) {
      setProjectSetting(repo, key, "repositoryReview", {
        requiredHumanApprovals: 0,
        retryTestJobs: [],
        reviewMentionApps: enabled ? [app] : [],
      })
      for (const [candidate, observed] of Object.entries(candidates))
        for (const [event, { facts, needsMention }] of Object.entries(activity))
          for (const elapsed of [4_999, 5_000, 10_000]) {
            const label = `${enabled}/${candidate}/${event}/${elapsed}`
            repo.atomic((db) => {
              clearReviewWatchIn(db, project, target)
              observeReviewWatchIn(db, observed.row, undefined, undefined, initialTime, timing)
              // Another app's receipt must not hide a login shared with Object.prototype.
              markReviewEnrollmentIn(
                db,
                project,
                target,
                revision,
                [],
                [event === "acknowledged" ? app : "other-app"],
                initialTime,
              )
              observeReviewWatchIn(
                db,
                observed.row,
                factsFor(revision, { viewerLogin: "git-service", ...facts, ...observed.facts }),
                undefined,
                initialTime + elapsed,
                timing,
              )
              const watch = readReviewWatchIn(db, project, target)
              const due = enabled && candidate === "ready" && elapsed >= 5_000 && needsMention
              expect(watch?.mentionDue ?? [], label).toEqual(due ? [app] : [])
              if (enabled && event !== "currentReview")
                expect(watch?.state, label).not.toBe("mergeReady")
            })
          }
    }
  } finally {
    repo.close()
    rmSync(project, { recursive: true, force: true })
  }
})
