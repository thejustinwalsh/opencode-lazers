import type { ReviewActionDeliveryResult } from "./review-action-delivery.ts"
import { reviewMentionBody, reviewMentionMarker } from "./review-enrollment.ts"
import { PROJECT_RECONCILIATION_INTERVAL_MS } from "../scheduler-coordinator.ts"
import { landingCancelledIn } from "./landing-binding.ts"
import {
  reviewVersion,
  sameAccount,
  verifyFeedbackResponses,
  type FeedbackAcknowledgement,
} from "./feedback-responses.ts"
import { randomUUID } from "node:crypto"
import type { Database } from "bun:sqlite"
import { createMachine, transition } from "xstate"
import type { TaskRepository } from "../../storage.ts"
import type { ActionsJob, GithubCheck, GithubReviewFacts } from "./github-review.ts"
import type { PrDeliveryRow } from "./store.ts"

import { globalSettingsIn, repositoryReviewIn } from "../../projects/settings.ts"
import { defaultCommentSkipConfidence } from "../../projects/setting-schemas.ts"
import type { CommentBatch, CommentJudge, CommentScores } from "./comment-triage.ts"
import type { ReviewTiming } from "../../projects/setting-schemas.ts"
export const reviewStates = [
  "discovering",
  "collectingFeedback",
  "retryingTests",
  "waiting",
  "feedback",
  "checkFailed",
  "reviewSetup",
  "humanReviewReady",
  "mergeReady",
] as const
export type ReviewState = (typeof reviewStates)[number]
export type ReviewPolicy = {
  requiredReviewers: readonly string[]
  draftChecks?: readonly string[]
  promoteDraft?: boolean
  reviewApps?: readonly string[]
  requiredChecks: readonly string[]
  requiredHumanApprovals: number
}
const defaultPolicy: ReviewPolicy = {
  requiredReviewers: [],
  requiredChecks: [],
  requiredHumanApprovals: 0,
}

type ReviewEvent = { type: "OBSERVE"; next: ReviewState }
export const prReviewMachine = createMachine({
  types: {} as { events: ReviewEvent },
  id: "pr-review-watch",
  initial: "discovering",
  states: Object.fromEntries(reviewStates.map((state) => [state, {}])),
  on: {
    OBSERVE: reviewStates.map((state) => ({
      guard: ({ event }: { event: ReviewEvent }) => event.next === state,
      target: "." + state,
    })),
  },
})

export type PrReviewAction = {
  followUp?: boolean
  commentBatch?: CommentBatch
  bypassReason?: string
  id: string
  projectDirectory: string
  targetID: string
  taskID: string
  head: string
  pullRequestNumber: number
  pullRequestURL: string
  kind: "feedback" | "checkFailed" | "humanReviewReady" | "mergeReady" | "reviewSetup"
  brief: string
}
export type PrReviewActionLease = {
  signal: AbortSignal
  assertCurrent(): void
}
export type PrReviewWatch = {
  state: ReviewState
  head: string
  base: string
  baseRevision: string | null
  observedAt: number
  brief: string
  openedAt: number
  actionID: string | null
  actionKey: string | null
  acknowledged: Record<string, string>
  items: Record<string, string>
  feedbackWindow?: { until: number; changedAt?: number; versions: Record<string, string> }
  reviewers: string[]
  draft?: boolean
  inaccessibleSince?: number
  autoMergeAllowed?: boolean | null
  autoMergeEnabled?: boolean | null
  reviewDecision?: GithubReviewFacts["decision"]
  requestedReviewers?: string[]
  approvals?: string[]
  jobs?: { name: string; status: string; conclusion: string | null }[]
  unresolvedThreads?: number
  retryJob?: ActionsJob
  retries?: Record<string, { jobID: string; until: number; error?: string }>
  enrollment?: {
    head: string
    attempted: string[]
    failure?: string
    mentioned?: Record<string, number>
  }
  mentionDue?: string[]
}
export const reviewDDL = `
  CREATE TABLE IF NOT EXISTS runner_pr_feedback_responses (
    project_directory TEXT NOT NULL,target_id TEXT NOT NULL,repository TEXT NOT NULL,pr INTEGER NOT NULL,
    item TEXT NOT NULL,version TEXT NOT NULL,outcome TEXT,reply_url TEXT,PRIMARY KEY(project_directory,target_id,repository,pr,item,version));

  CREATE TABLE IF NOT EXISTS runner_pr_comment_decisions (
    action_id TEXT PRIMARY KEY, project_directory TEXT NOT NULL, target_id TEXT NOT NULL,
    repository TEXT NOT NULL, pr INTEGER NOT NULL, head TEXT NOT NULL, created_at INTEGER NOT NULL, cutoff REAL,
    items TEXT NOT NULL, brief TEXT NOT NULL, scores TEXT, decision TEXT NOT NULL, reason TEXT NOT NULL, architect_response TEXT);
  CREATE INDEX IF NOT EXISTS runner_pr_comment_decisions_project ON runner_pr_comment_decisions(project_directory,repository);

  CREATE TABLE IF NOT EXISTS runner_pr_review_watches (
    project_directory TEXT NOT NULL,target_id TEXT NOT NULL,snapshot TEXT NOT NULL,
    PRIMARY KEY(project_directory,target_id));
  CREATE TABLE IF NOT EXISTS runner_pr_check_decisions (
    project_directory TEXT NOT NULL, target_id TEXT NOT NULL, action_id TEXT NOT NULL UNIQUE,
    action_json TEXT NOT NULL, notified_session TEXT, response TEXT, PRIMARY KEY(project_directory,target_id));
  CREATE INDEX IF NOT EXISTS runner_pr_check_decisions_pending ON runner_pr_check_decisions(project_directory,notified_session) WHERE response IS NULL;
  CREATE TABLE IF NOT EXISTS runner_pr_review_actions (
    id TEXT PRIMARY KEY, project_directory TEXT NOT NULL,target_id TEXT NOT NULL,action_json TEXT NOT NULL,
    due_at INTEGER,lease_owner TEXT,lease_until INTEGER,disposition TEXT, attempts INTEGER NOT NULL DEFAULT 0,
    UNIQUE(project_directory,target_id));
  CREATE INDEX IF NOT EXISTS runner_pr_review_actions_due ON runner_pr_review_actions(project_directory,due_at) WHERE due_at IS NOT NULL;
`
export function readReviewWatchIn(
  db: Database,
  project: string,
  targetID: string,
): PrReviewWatch | undefined {
  const row = db
    .query<{ snapshot: string }, [string, string]>(
      "SELECT snapshot FROM runner_pr_review_watches WHERE project_directory=? AND target_id=?",
    )
    .get(project, targetID)
  return row ? JSON.parse(row.snapshot) : undefined
}
export function clearReviewWatchIn(db: Database, project: string, targetID: string) {
  db.query("DELETE FROM runner_pr_review_actions WHERE project_directory=? AND target_id=?").run(
    project,
    targetID,
  )
  db.query("DELETE FROM runner_pr_review_watches WHERE project_directory=? AND target_id=?").run(
    project,
    targetID,
  )
}
export function markReviewEnrollmentIn(
  db: Database,
  project: string,
  targetID: string,
  head: string,
  reviewers: string[],
  mentions: string[] = [],
  now = Date.now(),
) {
  const watch = readReviewWatchIn(db, project, targetID)
  if (!watch || watch.head !== head) return
  const attempted = watch.enrollment?.head === head ? watch.enrollment.attempted : []
  const mentioned = watch.enrollment?.head === head ? watch.enrollment.mentioned : undefined
  watch.enrollment = {
    head,
    attempted: [...new Set([...attempted, ...reviewers])].sort(),
    ...((mentioned || mentions.length) && {
      mentioned: { ...mentioned, ...Object.fromEntries(mentions.map((login) => [login, now])) },
    }),
  }
  writeWatch(db, project, targetID, watch)
}
export function markReviewEnrollmentFailureIn(
  db: Database,
  project: string,
  targetID: string,
  head: string,
  reason: string | undefined,
) {
  const watch = readReviewWatchIn(db, project, targetID)
  if (!watch || watch.head !== head) return
  const attempted = watch.enrollment?.head === head ? watch.enrollment.attempted : []
  const mentioned = watch.enrollment?.head === head ? watch.enrollment.mentioned : undefined
  watch.enrollment = { head, attempted, failure: reason, ...(mentioned && { mentioned }) }
  writeWatch(db, project, targetID, watch)
}
type Item = { id: string; version: string; text: string }
type ReviewDecision = {
  retryJob?: ActionsJob
  nextReadAt?: number
  state: ReviewState
  brief: string
  key?: string
  items?: Item[]
  mentionDue?: string[]
}
function actor(login: string) {
  return login
    .toLowerCase()
    .replace(/^@/, "")
    .replace(/\[bot\]$/, "")
}
function jobName(name: string) {
  return name.trim().toLowerCase()
}
function checkKey(check: GithubReviewFacts["checks"][number]) {
  return [check.name, check.url, check.startedAt, check.completedAt, check.conclusion]
}
const retryKey = (job: ActionsJob) => JSON.stringify([job.runID, job.name])
function failedTests(
  failed: GithubCheck[],
  names: readonly string[],
  watch: PrReviewWatch,
  now: number,
): ReviewDecision {
  const brief = failed.map((c) => `${c.name}: ${c.conclusion} ${c.url ?? ""}`).join("\n")
  const failure = {
    state: "checkFailed" as const,
    brief,
    key: JSON.stringify([watch.baseRevision, failed.map(checkKey)]),
  }
  let next: ActionsJob | undefined
  let awaiting = false
  for (const check of failed) {
    const job = check.actionsJob
    if (
      !job ||
      !names.includes(check.name) ||
      !["FAILURE", "TIMED_OUT", "CANCELLED"].includes(check.conclusion ?? "")
    )
      return failure
    const previous = watch.retries?.[retryKey(job)]
    if (!previous) {
      next ??= job
      continue
    }
    if (previous.error) return { ...failure, brief: brief + "\n" + previous.error }
    if (previous.jobID !== job.jobID || now >= previous.until) return failure
    awaiting = true
  }
  return {
    state: "retryingTests",
    brief: "Waiting for the automatic test retry on GitHub.",
    retryJob: awaiting ? undefined : next,
  }
}
export function claimTestRetryIn(
  db: Database,
  project: string,
  target: string,
  head: string,
  now: number,
  waitMs: number,
) {
  const watch = readReviewWatchIn(db, project, target)
  const job = watch?.retryJob
  if (!watch || !job || watch.state !== "retryingTests" || watch.head !== head) return
  const key = retryKey(job)
  watch.retries ??= {}
  if (watch.retries[key]) return
  watch.retries[key] = { jobID: job.jobID, until: now + waitMs }
  delete watch.retryJob
  writeWatch(db, project, target, watch)
  return job
}
export function settleTestRetryIn(
  db: Database,
  project: string,
  target: string,
  head: string,
  job: ActionsJob,
  message: string | undefined,
) {
  const watch = readReviewWatchIn(db, project, target)
  const retry = watch?.retries?.[retryKey(job)]
  if (!watch || watch.head !== head || retry?.jobID !== job.jobID) return
  if (message === undefined) delete watch.retries![retryKey(job)]
  else retry.error = message
  writeWatch(db, project, target, watch)
}
function decision(
  facts: GithubReviewFacts,
  pullRequestURL: string,
  policy: ReviewPolicy,
  watch: PrReviewWatch,
  now: number,
  timing: ReviewTiming,
  retryJobs: readonly string[],
  mentionApps: readonly string[],
  acknowledgedItems: (items: Item[]) => Record<string, string>,
): ReviewDecision {
  if (!facts.complete || facts.head !== watch.head)
    return {
      state: "waiting",
      brief: "Waiting for a complete GitHub review observation on the current head.",
    }
  const reviews = facts.reviews
    .filter((r) => r.commit === watch.head)
    .sort((a, b) => (a.submittedAt ?? "").localeCompare(b.submittedAt ?? "") || a.id - b.id)
  const external = (login: string | null): login is string =>
    !!login && !sameAccount(login, facts.authorLogin)
  const reviewApps = new Set(
    [
      ...(policy.reviewApps ?? []),
      ...(facts.requestedBots ?? []),
      ...facts.requestedUsers.filter((login) => /\[bot\]$/i.test(login)),
    ].map(actor),
  )
  const assignedReviewers = new Set(
    [
      ...policy.requiredReviewers,
      ...(policy.reviewApps ?? []),
      ...watch.reviewers,
      ...facts.requestedUsers,
      ...(facts.requestedBots ?? []),
      ...facts.reviews.flatMap((r) => (r.author ? [r.author] : [])),
    ].map(actor),
  )
  const items: Item[] = []
  for (const review of facts.reviews) {
    if (
      !external(review.author) ||
      (!review.body.trim() &&
        !(review.state === "CHANGES_REQUESTED" && review.commit === watch.head)) ||
      !["COMMENTED", "CHANGES_REQUESTED", "APPROVED"].includes(review.state)
    )
      continue
    items.push({
      id: "review/" + review.id,
      version: reviewVersion(review),
      text: `Review #${review.id} from ${review.author} (${review.state}): ${review.body} ${pullRequestURL}#pullrequestreview-${review.id}`,
    })
  }
  for (const thread of facts.threads) {
    for (const c of thread.comments) {
      if (!external(c.author)) continue
      items.push({
        id: "inline/" + c.id,
        version: c.updatedAt ?? c.createdAt,
        text: `${c.author} on ${c.path ?? "the PR"}: ${c.body} ${c.url ?? pullRequestURL + "#discussion_r" + c.id}`,
      })
    }
  }
  for (const c of facts.comments.filter(
    (c) =>
      external(c.author) &&
      !(sameAccount(c.author, facts.viewerLogin ?? null) && c.body.endsWith(reviewMentionMarker)) &&
      (c.authorType === "User" || assignedReviewers.has(actor(c.author))),
  ))
    items.push({
      id: "comment/" + c.id,
      version: c.updatedAt ?? c.createdAt,
      text: `${c.author}: ${c.body} ${c.url ?? pullRequestURL + "#issuecomment-" + c.id}`,
    })
  Object.assign(watch.acknowledged, acknowledgedItems(items))
  const visible = new Map(items.map((i) => [i.id, i.version]))
  for (const [id, version] of Object.entries(watch.acknowledged))
    if (visible.get(id) !== version) delete watch.acknowledged[id]
  const fresh = items
    .filter((i) => watch.acknowledged[i.id] !== i.version)
    .sort((a, b) => a.id.localeCompare(b.id))
  if (fresh.length) {
    const previousVersions = watch.feedbackWindow?.versions ?? watch.items
    const versions = Object.fromEntries(fresh.map((item) => [item.id, item.version]))
    let changedAt = watch.feedbackWindow?.changedAt
    if (fresh.some((item) => previousVersions[item.id] !== item.version)) changedAt = now
    const until =
      changedAt === undefined
        ? (watch.feedbackWindow?.until ?? now)
        : changedAt + timing.reviewDebounceSeconds * 1_000
    watch.feedbackWindow = { until, changedAt, versions }
    if (now < until)
      return {
        state: "collectingFeedback",
        brief: "Waiting for the review comment quiet period to end.",
      }
    delete watch.feedbackWindow.changedAt
    return {
      state: "feedback",
      key: JSON.stringify(fresh.map((i) => [i.id, i.version])),
      items: fresh,
      brief: fresh.map((i) => i.id + " · " + i.text).join("\n"),
    }
  }
  delete watch.feedbackWindow
  const requiredJobs = new Set(policy.requiredChecks.map(jobName))
  const requiredReviewers = new Set([...policy.requiredReviewers.map(actor), ...reviewApps])
  const isReviewJob = (name: string) => reviewApps.has(actor(name))
  const checks = facts.checks.filter(
    (c) =>
      !requiredJobs.size ||
      requiredJobs.has(jobName(c.name)) ||
      retryJobs.includes(c.name) ||
      isReviewJob(c.name),
  )
  const failed = checks.filter(
    (c) =>
      c.status.toUpperCase() === "COMPLETED" &&
      !["SUCCESS", "SKIPPED", "NEUTRAL"].includes(c.conclusion?.toUpperCase() ?? ""),
  )
  if (facts.mergeable === "CONFLICTING")
    return {
      state: "checkFailed",
      brief: "GitHub reports conflicts with the PR base.",
      key: JSON.stringify([watch.baseRevision, "conflict"]),
    }
  if (failed.length) return failedTests(failed, retryJobs, watch, now)
  if (checks.some((c) => c.status.toUpperCase() !== "COMPLETED"))
    return {
      state: "waiting",
      brief:
        "Waiting for " +
        checks
          .filter((c) => c.status.toUpperCase() !== "COMPLETED")
          .map((c) => c.name)
          .join(", "),
    }
  const discoveryEnds = watch.openedAt + timing.reviewDiscoverySeconds * 1_000
  if (now < discoveryEnds)
    return {
      state: "discovering",
      nextReadAt: discoveryEnds,
      brief: "Waiting for reviewer assignment and GitHub jobs.",
    }
  const missingJobs = [...requiredJobs].filter(
    (n) => !facts.checks.some((c) => jobName(c.name) === n),
  )
  const outstanding = [...requiredReviewers].filter(
    (n) =>
      !n.startsWith("team:") &&
      !reviews.some(
        (r) =>
          r.author &&
          actor(r.author) === n &&
          ["COMMENTED", "APPROVED", "CHANGES_REQUESTED"].includes(r.state),
      ),
  )
  const assigned = new Set(
    [...facts.requestedUsers, ...facts.requestedTeams, ...(facts.requestedBots ?? [])].map(actor),
  )
  const missing = outstanding.filter(
    (n) => !assigned.has(n) && !facts.checks.some((c) => actor(c.name) === n),
  )
  if (missingJobs.length || missing.length) {
    const waiting =
      "Waiting for " +
      [...missingJobs.map((j) => "job " + j), ...missing.map((r) => "reviewer " + r)].join(", ")
    const nextReadAt = discoveryEnds + timing.reviewMissingGraceSeconds * 1_000
    if (now < nextReadAt) return { state: "waiting", brief: waiting, nextReadAt }
    const mentionDue: string[] = []
    const waitingForMention: number[] = []
    for (const login of missing) {
      if (!mentionApps.includes(login)) continue
      const body = reviewMentionBody(login, watch.head)
      const posted = facts.comments.find(
        (comment) =>
          comment.body === body && sameAccount(comment.author, facts.viewerLogin ?? null),
      )
      const mentioned = watch.enrollment?.mentioned
      const sent =
        mentioned && Object.hasOwn(mentioned, login)
          ? mentioned[login]
          : posted && Date.parse(posted.createdAt)
      if (sent === undefined) mentionDue.push(login)
      else {
        const due = sent + timing.reviewMissingGraceSeconds * 1_000
        if (now < due) waitingForMention.push(due)
      }
    }
    if (mentionDue.length || waitingForMention.length)
      return {
        state: "waiting",
        brief: waiting,
        mentionDue,
        ...(waitingForMention.length && { nextReadAt: Math.min(...waitingForMention) }),
      }
    const staleApps = missing.filter(
      (name) =>
        reviewApps.has(name) &&
        facts.reviews.some(
          (review) =>
            review.author &&
            actor(review.author) === name &&
            review.commit &&
            review.commit !== watch.head,
        ),
    )
    const brief = staleApps.length
      ? `${waiting}. The previous review belongs to an older commit. Verify the current PR head and base, then request a fresh review from ${staleApps.join(", ")} using the app's documented trigger. Wait for its review on the current head.`
      : waiting
    return { state: "reviewSetup", brief, key: brief }
  }
  if (facts.threads.some((t) => !t.resolved) || facts.decision === "CHANGES_REQUESTED")
    return {
      state: "humanReviewReady",
      brief:
        "A reviewer needs to resolve an outstanding thread or update the change request on GitHub.",
    }
  const bot = (login: string) => reviewApps.has(actor(login)) || /\[bot\]$/i.test(login)
  const absentReports = outstanding.filter(
    (name) =>
      bot(name) &&
      !assigned.has(name) &&
      checks.some((c) => actor(c.name) === name && c.status.toUpperCase() === "COMPLETED"),
  )
  if (absentReports.length) {
    const due = discoveryEnds + timing.reviewMissingGraceSeconds * 1_000
    if (now < due)
      return {
        state: "waiting",
        brief: "Waiting for the completed review job to submit its review.",
        nextReadAt: due,
      }
    const brief =
      "The review job finished without a submitted review for " +
      absentReports.join(", ") +
      ". Inspect the run before requesting another review."
    return { state: "reviewSetup", brief, key: brief }
  }
  if (outstanding.some(bot) || facts.requestedUsers.some(bot) || facts.requestedBots?.length)
    return now < discoveryEnds + timing.reviewMissingGraceSeconds * 1000
      ? { state: "waiting", brief: "Waiting for the assigned automated review on this head." }
      : {
          state: "reviewSetup",
          brief: "The assigned automated reviewer has not submitted a review on this head.",
          key: "missing-assigned-review",
        }
  const votes = new Map<string, string>()
  const objections = new Set<string>()
  for (const r of reviews) {
    if (r.author && r.state === "CHANGES_REQUESTED") objections.add(actor(r.author))
    if (r.author && (r.state === "APPROVED" || r.state === "DISMISSED"))
      objections.delete(actor(r.author))
    if (
      r.author &&
      external(r.author) &&
      r.authorType === "User" &&
      !bot(r.author) &&
      ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(r.state)
    )
      votes.set(actor(r.author), r.state)
  }
  if (objections.size)
    return {
      state: "humanReviewReady",
      brief:
        "Feedback was addressed locally. A reviewer still needs to update their change request on GitHub.",
    }
  watch.approvals = [...votes].filter(([, v]) => v === "APPROVED").map(([n]) => n)
  const approved = watch.approvals.length
  if (
    approved < policy.requiredHumanApprovals ||
    facts.decision === "REVIEW_REQUIRED" ||
    assigned.size ||
    outstanding.length
  )
    return {
      state: "humanReviewReady",
      brief: `Ready for human review. ${approved} distinct human approvals on this head${policy.requiredHumanApprovals ? " of " + policy.requiredHumanApprovals + " required" : ""}.`,
    }
  if (
    facts.mergeable !== "MERGEABLE" ||
    !["CLEAN", "HAS_HOOKS"].includes(facts.mergeStateStatus ?? "")
  )
    return {
      state: "waiting",
      brief: "Waiting for GitHub merge readiness (" + (facts.mergeStateStatus ?? "unknown") + ").",
    }
  return {
    state: "mergeReady",
    brief:
      "The current PR head passed the configured checks and review gates and is ready to merge.",
  }
}

function writeWatch(db: Database, project: string, targetID: string, watch: PrReviewWatch) {
  db.query(
    "INSERT INTO runner_pr_review_watches(project_directory,target_id,snapshot) VALUES(?,?,?) ON CONFLICT(project_directory,target_id) DO UPDATE SET snapshot=excluded.snapshot",
  ).run(project, targetID, JSON.stringify(watch))
}

function feedbackClassifierInput(
  items: Item[],
  facts: GithubReviewFacts,
): Pick<PrReviewAction, "commentBatch" | "bypassReason"> {
  const ids = new Set(items.map((item) => item.id))
  if (
    facts.decision === "CHANGES_REQUESTED" ||
    facts.reviews.some((r) => r.state === "CHANGES_REQUESTED" && ids.has("review/" + r.id))
  )
    return { bypassReason: "changes-requested" }
  if (facts.threads.some((t) => !t.resolved)) return { bypassReason: "unresolved-thread" }
  const oldest = facts.comments.reduce(
    (time, comment) =>
      ids.has("comment/" + comment.id) ? Math.min(time, Date.parse(comment.createdAt)) : time,
    Infinity,
  )
  return {
    commentBatch: {
      comments: items.map((i) => i.text),
      context: Number.isFinite(oldest)
        ? facts.comments
            .filter(
              (c) => !sameAccount(c.author, facts.authorLogin) && Date.parse(c.createdAt) < oldest,
            )
            .map((c) => c.author + ": " + c.body)
        : [],
    },
  }
}

function refreshFeedbackActionIn(
  db: Database,
  id: string,
  brief: string,
  input: ReturnType<typeof feedbackClassifierInput>,
) {
  const updated = db
    .query(
      `UPDATE runner_pr_review_actions SET action_json=json_patch(action_json,?2)
       WHERE id=?1 AND action_json<>json_patch(action_json,?2)`,
    )
    .run(
      id,
      JSON.stringify({
        brief,
        commentBatch: input.commentBatch ?? null,
        bypassReason: input.bypassReason ?? null,
      }),
    )
  if (!updated.changes) return
  // Revoke unfinished claims without changing the action ID or due time. A judge
  // already awaiting a score then fails its lease check instead of saving stale scores.
  db.query(
    `UPDATE runner_pr_review_actions SET lease_owner=NULL,lease_until=NULL
     WHERE id=? AND due_at IS NOT NULL AND lease_owner IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM runner_pr_comment_decisions d WHERE d.action_id=runner_pr_review_actions.id
           AND NOT (d.decision='wake' AND d.reason='interrupted')
       )`,
  ).run(id)
}

export function observeReviewWatchIn(
  db: Database,
  row: PrDeliveryRow,
  facts: GithubReviewFacts | undefined,
  policy: ReviewPolicy | undefined,
  now: number,
  timing = globalSettingsIn(db),
) {
  const project = row.projectDirectory,
    target = row.targetID
  const previous = readReviewWatchIn(db, project, target)
  const repoRules = repositoryReviewIn(db, project)
  if (
    !["stacked", "standalone"].includes(row.state) ||
    row.observation?.state !== "OPEN" ||
    (row.observation.draft !== false &&
      !policy?.promoteDraft &&
      !policy?.draftChecks?.length &&
      !repoRules.retryTestJobs.length) ||
    !row.currentHead ||
    row.reviewedHead !== row.currentHead ||
    !row.currentBaseBranch ||
    landingCancelledIn(db, project, target, row.taskID)
  ) {
    if (previous) clearReviewWatchIn(db, project, target)
    return !!previous
  }
  const continuing = previous?.head === row.currentHead && previous.base === row.currentBaseBranch
  const watch: PrReviewWatch = continuing
    ? { ...previous }
    : {
        head: row.currentHead,
        base: row.currentBaseBranch,
        baseRevision: row.currentBaseRevision,
        state: "discovering",
        observedAt: now,
        openedAt: now,
        brief: "",
        actionID: null,
        actionKey: null,
        acknowledged: { ...previous?.acknowledged },
        items: {},
        reviewers: [],
      }
  if (!continuing || watch.enrollment?.head !== watch.head) {
    const mentioned =
      previous?.enrollment?.head === watch.head ? previous.enrollment.mentioned : undefined
    watch.enrollment = { head: watch.head, attempted: [], ...(mentioned && { mentioned }) }
  }
  if (
    continuing &&
    previous.draft !== undefined &&
    previous.draft !== (row.observation.draft === true)
  )
    watch.openedAt = now
  watch.draft = row.observation.draft === true
  watch.baseRevision = row.currentBaseRevision
  watch.observedAt = now
  if (facts?.complete && facts.head === watch.head) {
    watch.reviewers = [
      ...new Set([
        ...watch.reviewers,
        ...(facts.requestedBots ?? []).map(actor),
        ...facts.requestedUsers.filter((n) => /\[bot\]$/i.test(n)).map(actor),
      ]),
    ]
    watch.requestedReviewers = [
      ...facts.requestedUsers,
      ...facts.requestedTeams,
      ...(facts.requestedBots ?? []),
    ]
    watch.autoMergeAllowed = facts.autoMergeAllowed
    watch.autoMergeEnabled = facts.autoMergeEnabled
    watch.reviewDecision = facts.decision
    watch.unresolvedThreads = facts.threads.filter((t) => !t.resolved).length
    watch.jobs = facts.checks.map(({ name, status, conclusion }) => ({ name, status, conclusion }))
  }
  const effectivePolicy = {
    ...(policy ?? defaultPolicy),
    reviewApps: [
      ...new Set([...(policy?.reviewApps ?? []), ...(repoRules.reviewMentionApps ?? [])]),
    ],
    requiredHumanApprovals: Math.max(
      policy?.requiredHumanApprovals ?? 0,
      repoRules.requiredHumanApprovals,
    ),
  }
  const draft = row.observation.draft === true
  const enrollmentProblem = watch.enrollment?.failure
  const accessProblem = row.observation.reviewProblem
  if (accessProblem) watch.inaccessibleSince ??= now
  else delete watch.inaccessibleSince
  const discoveryEnds = watch.openedAt + timing.reviewDiscoverySeconds * 1_000
  const failedDraft =
    draft && facts?.complete && facts.head === watch.head
      ? facts.checks.filter(
          (c) =>
            (policy?.draftChecks?.includes(c.name) || repoRules.retryTestJobs.includes(c.name)) &&
            c.status === "COMPLETED" &&
            !["SUCCESS", "SKIPPED", "NEUTRAL"].includes(c.conclusion ?? ""),
        )
      : []
  const next: ReviewDecision = failedDraft.length
    ? failedTests(failedDraft, repoRules.retryTestJobs, watch, now)
    : enrollmentProblem
      ? {
          state: "reviewSetup",
          brief: enrollmentProblem,
          key: enrollmentProblem,
        }
      : accessProblem
        ? {
            state:
              now - (watch.inaccessibleSince ?? now) >= timing.reviewPollSeconds * 1_000
                ? "reviewSetup"
                : "waiting",
            brief: "GitHub review data is unavailable. " + accessProblem,
            key: accessProblem,
          }
        : draft
          ? {
              state: "waiting",
              brief: "Waiting for local acceptance, draft checks and GitHub promotion.",
            }
          : facts
            ? decision(
                facts,
                row.pullRequestURL,
                effectivePolicy,
                watch,
                now,
                timing,
                repoRules.retryTestJobs,
                repoRules.reviewMentionApps ?? [],
                (items) => {
                  if (!items.length) return {}
                  const rows = db
                    .query<{ versions: string }, [string, string, string, string, number]>(
                      `SELECT json_group_object(r.item,r.version) AS versions FROM json_each(?) j JOIN runner_pr_feedback_responses r
                   ON r.project_directory=? AND r.target_id=? AND r.repository=? AND r.pr=? AND r.item=j.key AND r.version=j.value`,
                    )
                    .get(
                      JSON.stringify(Object.fromEntries(items.map((i) => [i.id, i.version]))),
                      project,
                      target,
                      row.repository,
                      row.pullRequestNumber,
                    )
                  return JSON.parse(rows?.versions ?? "{}") as Record<string, string>
                },
              )
            : {
                state: "discovering",
                brief: "Waiting for the scheduled GitHub review observation.",
                nextReadAt: !continuing || now < discoveryEnds ? discoveryEnds : undefined,
              }
  watch.state = transition(
    prReviewMachine,
    prReviewMachine.resolveState({ value: watch.state, context: {} }),
    { type: "OBSERVE", next: next.state },
  )[0].value as ReviewState
  watch.retryJob = next.retryJob
  watch.mentionDue = next.mentionDue
  watch.brief = next.brief
  const nextReadAt =
    watch.state === "collectingFeedback" ? watch.feedbackWindow?.until : next.nextReadAt
  if (nextReadAt !== undefined) {
    db.query(
      "UPDATE runner_pr_deliveries SET next_wake_at=? WHERE project_directory=? AND target_id=? AND (next_wake_at IS NULL OR next_wake_at>?)",
    ).run(nextReadAt, project, target, nextReadAt)
  }
  const actionable =
    watch.state !== "waiting" &&
    watch.state !== "discovering" &&
    watch.state !== "retryingTests" &&
    watch.state !== "collectingFeedback"
  const key = actionable
    ? JSON.stringify([watch.head, watch.baseRevision, watch.state, "key" in next ? next.key : null])
    : null
  const classifierInput =
    next.items && facts ? feedbackClassifierInput(next.items, facts) : undefined
  let rearmed = false
  if (!continuing || previous.actionKey !== key) {
    db.query("DELETE FROM runner_pr_review_actions WHERE project_directory=? AND target_id=?").run(
      project,
      target,
    )
    watch.actionKey = key
    watch.actionID = null
    watch.items = {}
    if (key) {
      const action: PrReviewAction = {
        id: randomUUID(),
        projectDirectory: project,
        taskID: row.taskID,
        targetID: target,
        head: watch.head,
        pullRequestNumber: row.pullRequestNumber,
        pullRequestURL: row.pullRequestURL,
        kind: watch.state as PrReviewAction["kind"],
        brief: watch.brief,
        ...classifierInput,
      }
      if (action.kind === "checkFailed")
        db.query(
          `INSERT INTO runner_pr_check_decisions(project_directory,target_id,action_id,action_json)
          VALUES(?,?,?,?) ON CONFLICT(project_directory,target_id) DO UPDATE SET
          action_id=excluded.action_id,action_json=excluded.action_json,response=NULL,notified_session=NULL`,
        ).run(project, target, action.id, JSON.stringify(action))
      watch.actionID = action.id
      if ("items" in next && next.items)
        watch.items = Object.fromEntries(next.items.map((i) => [i.id, i.version]))
      db.query(
        "INSERT INTO runner_pr_review_actions(id,project_directory,target_id,action_json,due_at) VALUES(?,?,?,?,?)",
      ).run(action.id, project, target, JSON.stringify(action), now)
    }
  } else if (classifierInput && watch.actionID) {
    refreshFeedbackActionIn(db, watch.actionID, watch.brief, classifierInput)
    // Repair previously delivered feedback that was left without a scheduled follow-up.
    rearmed =
      db
        .query(
          `UPDATE runner_pr_review_actions
       SET due_at=?,action_json=json_set(action_json,'$.followUp',json('true'))
       WHERE id=? AND due_at IS NULL AND disposition IS NULL AND attempts>0
         AND json_extract(action_json,'$.followUp') IS NULL`,
        )
        .run(now, watch.actionID).changes > 0
  }
  writeWatch(db, project, target, watch)
  return (
    rearmed ||
    watch.state !== previous?.state ||
    watch.brief !== previous.brief ||
    watch.actionID !== previous.actionID
  )
}

function recordPrFeedback(
  repository: TaskRepository,
  targetID: string,
  actionID: string,
  response: string | FeedbackAcknowledgement,
  now: number,
) {
  return repository.atomic((db) => {
    const project = repository.projectDirectory
    const watch = readReviewWatchIn(db, project, targetID)
    const delivery = db
      .query<{ repository: string; pr: number }, [string, string]>(
        "SELECT repository,pull_request_number AS pr FROM runner_pr_deliveries WHERE project_directory=? AND target_id=?",
      )
      .get(project, targetID)
    const issued =
      delivery &&
      db
        .query<{ items: string }, [string, string, string, string, number]>(
          "SELECT items FROM runner_pr_comment_decisions WHERE action_id=? AND project_directory=? AND target_id=? AND repository=? AND pr=?",
        )
        .get(actionID, project, targetID, delivery.repository, delivery.pr)
    const items: Record<string, string> | undefined =
      watch?.state === "feedback" && watch.actionID === actionID
        ? watch.items
        : issued
          ? JSON.parse(issued.items)
          : undefined
    if (!delivery || !items)
      throw new Error(
        "The feedback action changed. Inspect the current task before recording a response.",
      )
    let threadsToResolve: string[] = []
    if (typeof response !== "string") {
      if (delivery.repository !== response.repository || delivery.pr !== response.pr)
        throw new Error("The task is now bound to a different PR.")
      threadsToResolve = verifyFeedbackResponses(items, response.answers, response.facts)
    }
    const disposition = typeof response === "string" ? response : JSON.stringify(response.answers)
    const record = db.query(
      "INSERT OR IGNORE INTO runner_pr_feedback_responses(project_directory,target_id,repository,pr,item,version,outcome,reply_url) VALUES(?,?,?,?,?,?,?,?)",
    )
    if (typeof response === "string") {
      for (const [id, version] of Object.entries(items))
        record.run(project, targetID, delivery.repository, delivery.pr, id, version, null, null)
    } else {
      for (const answer of response.answers)
        record.run(
          project,
          targetID,
          delivery.repository,
          delivery.pr,
          answer.itemID,
          items[answer.itemID]!,
          answer.outcome,
          answer.replyURL,
        )
    }
    db.query(
      "UPDATE runner_pr_comment_decisions SET architect_response=? WHERE action_id=? AND decision='wake'",
    ).run(disposition, actionID)
    if (watch && watch.state === "feedback") {
      for (const [id, version] of Object.entries(items))
        if (watch.items[id] === version) watch.acknowledged[id] = version
      writeWatch(db, project, targetID, watch)
      if (Object.entries(watch.items).every(([id, version]) => watch.acknowledged[id] === version))
        db.query(
          "UPDATE runner_pr_review_actions SET disposition=?,due_at=NULL WHERE project_directory=? AND target_id=? AND id=?",
        ).run(disposition, project, targetID, watch.actionID)
    }
    db.query(
      "UPDATE runner_pr_deliveries SET next_wake_at=? WHERE project_directory=? AND target_id=?",
    ).run(now, project, targetID)
    repository.changed()
    return threadsToResolve
  })
}

export function acknowledgePrFeedback(
  repository: TaskRepository,
  targetID: string,
  actionID: string,
  response: FeedbackAcknowledgement,
  now = Date.now(),
) {
  return recordPrFeedback(repository, targetID, actionID, response, now)
}

function reviewActionClaimCurrentIn(
  db: Database,
  action: PrReviewAction,
  owner: string,
  leaseUntil: number,
  now: number,
  requireDue = true,
): boolean {
  const claimed = db
    .query(
      `SELECT 1 FROM runner_pr_review_actions a
       JOIN runner_pr_deliveries d USING(project_directory,target_id)
       WHERE a.id=? AND a.project_directory=? AND a.target_id=? AND a.lease_owner=?
         AND a.lease_until=? AND a.lease_until>? ${requireDue ? "AND a.due_at IS NOT NULL" : ""}
         AND d.reason IS NULL AND d.state IN ('stacked','standalone')
         AND d.reviewed_head=d.current_head AND d.reviewed_head=?`,
    )
    .get(action.id, action.projectDirectory, action.targetID, owner, leaseUntil, now, action.head)
  if (
    !claimed ||
    (requireDue && landingCancelledIn(db, action.projectDirectory, action.targetID, action.taskID))
  )
    return false
  const watch = readReviewWatchIn(db, action.projectDirectory, action.targetID)
  return watch?.actionID === action.id && watch.state === action.kind && watch.head === action.head
}

function reviewActionLease(
  repository: TaskRepository,
  action: PrReviewAction,
  owner: string,
  leaseUntil: number,
  now: () => number,
  shutdown: AbortSignal,
): PrReviewActionLease & { dispose(): void } {
  const controller = new AbortController()
  const timeout = setTimeout(
    () => {
      controller.abort(new DOMException("The PR review action lease expired.", "AbortError"))
    },
    Math.max(0, leaseUntil - now()),
  )
  const signal = AbortSignal.any([shutdown, controller.signal])
  const assertCurrent = () => {
    signal.throwIfAborted()
    if (
      now() >= leaseUntil ||
      !repository.read((db) => reviewActionClaimCurrentIn(db, action, owner, leaseUntil, now()))
    ) {
      controller.abort(
        new DOMException("The PR review action lease is no longer current.", "AbortError"),
      )
      signal.throwIfAborted()
    }
  }
  return { signal, assertCurrent, dispose: () => clearTimeout(timeout) }
}

function currentFeedbackWatchIn(
  db: Database,
  project: string,
  action: PrReviewAction,
  owner: string,
  leaseUntil: number,
  now: number,
) {
  if (!reviewActionClaimCurrentIn(db, action, owner, leaseUntil, now)) return
  const watch = readReviewWatchIn(db, project, action.targetID)
  return watch?.state === "feedback" && watch.actionID === action.id && watch.head === action.head
    ? watch
    : undefined
}

function feedbackDecisionReason(
  action: PrReviewAction,
  watch: PrReviewWatch,
  cutoff: number | null,
  canJudge: boolean,
) {
  if (action.bypassReason) return action.bypassReason
  if (watch.unresolvedThreads) return "unresolved-thread"
  if (watch.reviewDecision === "CHANGES_REQUESTED") return "changes-requested"
  if (cutoff === null) return "disabled"
  return canJudge ? "interrupted" : "unavailable"
}

function resumeInterruptedDecisionIn(
  db: Database,
  action: PrReviewAction,
  cutoff: number | null,
  reason: string,
): boolean {
  const decision = db
    .query<{ cutoff: number | null; decision: string; reason: string }, [string]>(
      "SELECT cutoff,decision,reason FROM runner_pr_comment_decisions WHERE action_id=?",
    )
    .get(action.id)
  if (decision?.decision !== "wake" || decision.reason !== "interrupted") return false
  const resume = reason === "interrupted" && cutoff !== null && decision.cutoff === cutoff
  db.query(
    "UPDATE runner_pr_comment_decisions SET brief=?2,reason=?3 WHERE action_id=?1 AND decision='wake' AND reason='interrupted' AND (brief<>?2 OR reason<>?3)",
  ).run(
    action.id,
    action.brief,
    !resume && reason === "interrupted" ? "policy-or-review-changed" : reason,
  )
  return resume
}

function prepareFeedbackDecisionIn(
  db: Database,
  project: string,
  action: PrReviewAction,
  owner: string,
  leaseUntil: number,
  now: number,
  canJudge: boolean,
): { cutoff: number } | undefined {
  const watch = currentFeedbackWatchIn(db, project, action, owner, leaseUntil, now)
  if (!watch) return
  const configuredCutoff = repositoryReviewIn(db, project).commentSkipConfidence
  const cutoff = configuredCutoff === undefined ? defaultCommentSkipConfidence : configuredCutoff
  const reason = feedbackDecisionReason(action, watch, cutoff, canJudge)
  db.query(
    `INSERT OR IGNORE INTO runner_pr_comment_decisions(action_id,project_directory,target_id,repository,pr,head,created_at,cutoff,items,brief,decision,reason)
     SELECT ?,project_directory,target_id,repository,?,?,?,?,?,?,'wake',? FROM runner_pr_deliveries WHERE project_directory=? AND target_id=? AND reviewed_head=current_head AND reviewed_head=?`,
  ).run(
    action.id,
    action.pullRequestNumber,
    action.head,
    now,
    cutoff,
    JSON.stringify(watch.items),
    action.brief,
    reason,
    project,
    action.targetID,
    action.head,
  )
  const resume = resumeInterruptedDecisionIn(db, action, cutoff, reason)
  if (!resume || cutoff === null) return
  return { cutoff }
}

async function triageFeedback(
  repository: TaskRepository,
  action: PrReviewAction,
  owner: string,
  leaseUntil: number,
  now: () => number,
  lease: PrReviewActionLease,
  judge?: CommentJudge,
) {
  const project = repository.projectDirectory
  const limits = (db: Database) => {
    const setting = repositoryReviewIn(db, project).commentSkipConfidence
    return setting === undefined ? defaultCommentSkipConfidence : setting
  }
  const currentWatch = (db: Database) =>
    currentFeedbackWatchIn(db, project, action, owner, leaseUntil, now())
  const pending = repository.atomic((db) =>
    prepareFeedbackDecisionIn(
      db,
      project,
      action,
      owner,
      leaseUntil,
      now(),
      Boolean(judge && action.commentBatch),
    ),
  )
  if (!pending) return false
  if (!judge || !action.commentBatch) {
    repository.atomic((db) => {
      if (!currentWatch(db)) return
      db.query(
        "UPDATE runner_pr_comment_decisions SET decision='wake',reason='unavailable' WHERE action_id=? AND decision='wake' AND reason='interrupted'",
      ).run(action.id)
    })
    return false
  }
  let scores: CommentScores | undefined
  let reason = "model-unavailable"
  try {
    lease.assertCurrent()
    scores = await judge(action.commentBatch, pending.cutoff, lease.signal)
    if (scores) reason = "below-cutoff"
  } catch {
    lease.signal.throwIfAborted()
    reason = "classifier-error"
  }
  lease.assertCurrent()
  return repository.atomic((db) => {
    const watch = currentWatch(db)
    if (!watch) return true
    const cutoff = limits(db)
    const score = scores?.focused ?? scores?.broad
    const eligible =
      cutoff === pending.cutoff &&
      !watch.unresolvedThreads &&
      watch.reviewDecision !== "CHANGES_REQUESTED"
    const skip =
      eligible &&
      cutoff !== null &&
      score !== undefined &&
      Number.isFinite(score) &&
      score >= cutoff &&
      score <= 1
    db.query(
      "UPDATE runner_pr_comment_decisions SET scores=?,decision=?,reason=? WHERE action_id=?",
    ).run(
      scores ? JSON.stringify(scores) : null,
      skip ? "skip" : "wake",
      skip ? "informational" : eligible ? reason : "policy-or-review-changed",
      action.id,
    )
    if (skip)
      recordPrFeedback(
        repository,
        action.targetID,
        action.id,
        `Informational feedback (score ${score}, cutoff ${cutoff}).`,
        now(),
      )
    return skip
  })
}

type ReviewActionClaim = {
  id: string
  action_json: string
  disposition: string | null
  attempts: number
  lease_until: number
}

type ReviewActionDelivery = (
  action: PrReviewAction,
  signal: AbortSignal,
  lease: PrReviewActionLease,
) => Promise<ReviewActionDeliveryResult>
type ReviewActionPreparation = (
  action: PrReviewAction,
  lease: PrReviewActionLease,
) => Promise<"submitted" | "manual" | "retry" | void>

function retryMalformedActionClaim(
  repository: TaskRepository,
  project: string,
  claim: ReviewActionClaim,
  owner: string,
  now: () => number,
) {
  repository.atomic((db) =>
    db
      .query(
        "UPDATE runner_pr_review_actions SET attempts=attempts+1,due_at=?,lease_until=NULL,lease_owner=NULL WHERE id=? AND project_directory=? AND lease_owner=? AND lease_until=? AND lease_until>?",
      )
      .run(now() + 60_000, claim.id, project, owner, claim.lease_until, now()),
  )
}

async function prepareMergeAction(
  repository: TaskRepository,
  action: PrReviewAction,
  claim: ReviewActionClaim,
  owner: string,
  lease: PrReviewActionLease,
  now: () => number,
  shutdown: AbortSignal,
  prepare: ReviewActionPreparation,
): Promise<"submitted" | "manual" | "retry" | void> {
  let preparation: "submitted" | "manual" | "retry" | void
  try {
    lease.assertCurrent()
    preparation = await prepare(action, lease)
    lease.assertCurrent()
  } catch (error) {
    shutdown.throwIfAborted()
    lease.signal.throwIfAborted()
    preparation = "retry"
    action.brief = "Automatic merge could not be confirmed. " + String(error)
  }
  if (preparation === "retry" && claim.attempts >= 2) {
    preparation = "manual"
    action.brief =
      "Automatic merge could not be confirmed after three attempts. Inspect the PR on GitHub before merging. " +
      action.brief
  }
  if (preparation === "manual" || preparation === "submitted")
    repository.atomic((db) => {
      if (!reviewActionClaimCurrentIn(db, action, owner, claim.lease_until, now())) return
      db.query(
        "UPDATE runner_pr_review_actions SET disposition=?,action_json=? WHERE id=? AND lease_owner=? AND lease_until=? AND lease_until>?",
      ).run(preparation, JSON.stringify(action), claim.id, owner, claim.lease_until, now())
    })
  return preparation
}

/** A reply wakes only the review deliveries parked on this native session. */
export function wakeReviewActionsAfterForm(
  repository: TaskRepository,
  sessionID: string,
  now: number,
) {
  return repository.atomic(
    (db) =>
      db
        .query(
          `UPDATE runner_pr_review_actions SET due_at=?
       WHERE project_directory=? AND due_at>? AND json_extract(action_json,'$.waitingForInput')=?`,
        )
        .run(now, repository.projectDirectory, now, sessionID).changes > 0,
  )
}

function finishReviewActionClaim(
  repository: TaskRepository,
  action: PrReviewAction,
  claim: ReviewActionClaim,
  owner: string,
  now: () => number,
  result: ReviewActionDeliveryResult,
  lease: PrReviewActionLease & { dispose(): void },
) {
  try {
    if (lease.signal.aborted) return
    repository.atomic((db) => {
      if (!reviewActionClaimCurrentIn(db, action, owner, claim.lease_until, now(), false)) return
      const waiting = typeof result === "object" ? result.waitingForInput : null
      const done = result === "delivered"
      const followUp = done && action.kind === "feedback" && !action.followUp
      const due = followUp
        ? now() + PROJECT_RECONCILIATION_INTERVAL_MS
        : done
          ? null
          : now() + (waiting ? 3_600_000 : 60_000)
      db.query(
        `UPDATE runner_pr_review_actions SET attempts=attempts+?,

         due_at=CASE WHEN due_at IS NULL THEN NULL ELSE ? END,
         action_json=CASE
           WHEN ? IS NOT NULL AND due_at IS NOT NULL THEN json_set(action_json,'$.waitingForInput',?)
           WHEN ? AND due_at IS NOT NULL THEN json_set(json_remove(action_json,'$.waitingForInput'),'$.followUp',json('true'))
           ELSE json_remove(action_json,'$.waitingForInput') END,
         lease_until=NULL,lease_owner=NULL
         WHERE id=? AND lease_owner=? AND lease_until=? AND lease_until>?`,
      ).run(
        waiting ? 0 : 1,
        due,
        waiting,
        waiting,
        followUp ? 1 : 0,
        claim.id,
        owner,
        claim.lease_until,
        now(),
      )
    })
  } finally {
    lease.dispose()
  }
}

async function deliverReviewActionClaim(
  repository: TaskRepository,
  action: PrReviewAction,
  claim: ReviewActionClaim,
  owner: string,
  now: () => number,
  signal: AbortSignal,
  deliver: ReviewActionDelivery,
  prepare?: ReviewActionPreparation,
  judge?: CommentJudge,
): Promise<void> {
  let result: ReviewActionDeliveryResult = "retry"
  const lease = reviewActionLease(repository, action, owner, claim.lease_until, now, signal)
  try {
    lease.assertCurrent()
    if (
      action.kind === "feedback" &&
      (await triageFeedback(repository, action, owner, claim.lease_until, now, lease, judge))
    ) {
      result = "delivered"
      return
    }
    if (claim.disposition === "submitted") {
      result = "delivered"
      return
    }
    if (!claim.disposition && prepare && action.kind === "mergeReady") {
      const preparation = await prepareMergeAction(
        repository,
        action,
        claim,
        owner,
        lease,
        now,
        signal,
        prepare,
      )
      if (preparation === "submitted") {
        result = "delivered"
        return
      }
      if (preparation === "retry") return
    }
    lease.assertCurrent()
    result = await deliver(action, lease.signal, lease)
  } catch {
    signal.throwIfAborted()
  } finally {
    finishReviewActionClaim(repository, action, claim, owner, now, result, lease)
  }
}

export async function deliverDueReviewActions(
  repository: TaskRepository,
  now: () => number,
  owner: string,
  leaseMs: number,
  signal: AbortSignal,
  deliver: ReviewActionDelivery,
  beforeDeliver?: ReviewActionPreparation,
  judge?: CommentJudge,
) {
  signal.throwIfAborted()
  const project = repository.projectDirectory
  const claimedAt = now()
  const leaseUntil = claimedAt + leaseMs
  const claims = repository.atomic((db) =>
    db
      .query<ReviewActionClaim, [string, number, string, number, number]>(
        `UPDATE runner_pr_review_actions SET lease_owner=?,lease_until=? WHERE id IN (
      SELECT a.id FROM runner_pr_review_actions a JOIN runner_pr_deliveries d USING(project_directory,target_id)
      WHERE a.project_directory=? AND a.due_at<=? AND coalesce(a.lease_until,0)<=? AND d.reason IS NULL
      AND d.state IN ('stacked','standalone') AND d.reviewed_head=d.current_head ORDER BY a.due_at LIMIT 4
     ) RETURNING id,action_json,disposition,attempts,lease_until`,
      )
      .all(owner, leaseUntil, project, claimedAt, claimedAt),
  )
  for (const claim of claims) {
    signal.throwIfAborted()
    let action: PrReviewAction
    try {
      action = JSON.parse(claim.action_json) as PrReviewAction
      if (!action.projectDirectory) action.projectDirectory = project
    } catch {
      retryMalformedActionClaim(repository, project, claim, owner, now)
      continue
    }
    await deliverReviewActionClaim(
      repository,
      action,
      claim,
      owner,
      now,
      signal,
      deliver,
      beforeDeliver,
      judge,
    )
  }
}
