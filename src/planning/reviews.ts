import { randomUUID } from "node:crypto"
import { realpathSync } from "node:fs"
import { sharedInFlight } from "../core/process-shared.ts"
import {
  parsePlanningResult,
  type FindingSeverity,
  type PlanningAgentId as AgentID,
} from "./contract.ts"
import { PlanningBody, type Validation } from "./draft.ts"
import { pathCheck } from "./checks.ts"
import { privacyStats, safeText } from "../trajectory/privacy.ts"
import type { ModelRef, PlanningHost } from "./host.ts"
import { planningReviewMessage } from "./prompt.ts"
import { renderBreakdown, renderFullPlan, type ReviewSummary } from "./render.ts"
import type {
  FindingRow,
  PlanningStore,
  QuestionRow,
  ReviewRow,
  ReviewStage,
  RunRow,
} from "./store.ts"
import type { Database } from "bun:sqlite"

/** Why an agent is in the review. `all` is the default: every planning agent runs. */
export type AgentSelection = {
  agent: AgentID
  source: "all" | "decision" | "architect" | "rule:stored-data" | "final"
}

/** What a review needs to run again after a restart, kept in `planning_reviews.selection_json`. */
type ReviewSelection = {
  agents: AgentSelection[]
  parentSessionID: string
  directory: string
}

export type ReviewResult = {
  reviewID: string
  planningID: string
  revision: number
  stage: ReviewStage
  agents: {
    agent: AgentID
    status: "reviewed" | "not-run"
    reason?: string
    attempts: number
    tokens: number
    durationMs: number
    bySeverity: Record<FindingSeverity, number>
  }[]
  findings: FindingRow[]
  questions: QuestionRow[]
  summary: ReviewSummary
  breakdown: string
  runbook?: string
}

type RepoMapFacts = { text: string; hash: string; tokens: number; paths: ReadonlySet<string> }

export type PlanningReviewsDeps = {
  scope: { databasePath: string; projectDirectory: string }
  store: PlanningStore
  host: PlanningHost
  now: () => number
  /** Wait between observations of the children; 0 in tests. */
  pollMs?: number
  mapFor: (directory: string) => Promise<RepoMapFacts>
  /** Reports a settled review nobody was waiting for, once, to the Architect's session. */
  notify: (sessionID: string, id: string, text: string) => Promise<void>
  title: (agent: AgentID, revision: number) => string
  model?: () => ModelRef | undefined
  /**
   * USD per million tokens for the model a run used, from the configured price sources; `undefined`
   * when no source prices it. A review's cost is shown only when every run it counts was priced,
   * and it is never a limit.
   */
  price?: (model: ModelRef) => RunPrice | undefined
  /** Shared completion adapter for live planning children. Omitted for legacy callers/runs. */
  completion?: {
    tool: (agent: AgentID) => string
    failureLimit: (agent: AgentID) => number
  }
}

export type RunPrice = { input: number; output: number; cacheRead?: number }

const PLANNING_COMPLETION_REMINDER_EXHAUSTED =
  "Planning review ended before completion after one reminder."

/** Adapter passed to the shared role-completion tool for a planning child. */
export function validatePlanningCompletion(work: unknown, expectedRole?: string) {
  if (work === undefined || work === null)
    return {
      error:
        "Submit the planning result in work through this tool. The self-evaluation packet follows after the checks pass.",
    }
  try {
    const result = parsePlanningResult(typeof work === "string" ? work : JSON.stringify(work))
    if (expectedRole && result.agent !== expectedRole)
      return { error: `Planning result belongs to ${result.agent}, not ${expectedRole}.` }
    return { data: result }
  } catch (error) {
    return {
      error: `Planning result is invalid: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

/** A planning end-tool call is valid only for an unsettled, still-admitted child run. */
export function planningCompletionIsActive(db: Database, operationID: string) {
  return Boolean(
    db
      .query(
        `SELECT 1 FROM planning_runs r JOIN planning_reviews v ON v.id=r.review_id
         WHERE r.id=? AND r.state IN ('starting','running') AND v.settled_at IS NULL`,
      )
      .get(operationID),
  )
}

/** Cost of runs in USD, or undefined when any run has no price or no recorded model. */
export function runsCost(
  runs: readonly RunRow[],
  price?: (model: ModelRef) => RunPrice | undefined,
) {
  if (!price || !runs.length) return undefined
  let total = 0
  for (const run of runs) {
    if (!run.modelJson) return undefined
    const rates = price(JSON.parse(run.modelJson) as ModelRef)
    if (!rates) return undefined
    total +=
      ((run.inputTokens ?? 0) * rates.input +
        (run.outputTokens ?? 0) * rates.output +
        (run.cacheReadTokens ?? 0) * (rates.cacheRead ?? 0)) /
      1_000_000
  }
  return total
}

const sessionID = () => `ses_${randomUUID()}`
const messageID = () => `msg_${randomUUID().replaceAll("-", "")}`

/** The notice's message id: stable for a review, so a repeated notice is the same message. */
export const reviewNoticeID = (reviewID: string) => `msg_${reviewID.replaceAll("-", "")}`

const emptySeverities = (): Record<FindingSeverity, number> => ({
  blocker: 0,
  major: 0,
  minor: 0,
  nit: 0,
})

export class PlanningReviews {
  /** Reviews a caller in this process is waiting on; `tick` leaves them to that caller. */
  private readonly live = new Set<string>()
  private readonly prompted = new Set<string>()
  private readonly seenUpdate = new Map<string, number>()
  private readonly maps = new Map<string, RepoMapFacts>()
  private readonly advancing = sharedInFlight<ReviewRow>("planning-reviews.advancing")
  private readonly scope: string
  /** Delivery deduplication only; recovery continues against current stored runs. */
  private readonly hostErrorNotices = new Map<string, { text: string; id: string; sent: boolean }>()

  constructor(private readonly deps: PlanningReviewsDeps) {
    this.scope = JSON.stringify([
      realpathSync(deps.scope.databasePath),
      realpathSync(deps.scope.projectDirectory),
    ])
  }

  private advancementKey(reviewID: string) {
    return `${this.scope}:${reviewID}`
  }

  private selection(review: ReviewRow): ReviewSelection {
    return JSON.parse(review.selectionJson) as ReviewSelection
  }

  private async map(directory: string, reviewID: string) {
    let map = this.maps.get(reviewID)
    if (!map) this.maps.set(reviewID, (map = await this.deps.mapFor(directory)))
    return map
  }

  /** Starts a review, or joins the open one of the same plan, stage and revision. */
  async start(input: {
    planningID: string
    stage: ReviewStage
    agents: AgentSelection[]
    parentSessionID: string
    directory: string
  }): Promise<ReviewRow> {
    const { store, now } = this.deps
    const planning = store.planning(input.planningID)
    if (!planning || planning.revision === 0)
      throw new Error(`Unknown planning ${input.planningID}`)
    const open = store.openReview(planning.id, input.stage, planning.revision)
    if (open) return open
    if (input.stage === "review") {
      if (!["drafted", "questions-open", "in-review"].includes(planning.state))
        throw new Error(`plan is ${planning.state}; it cannot be reviewed`)
      store.move(planning.id, "in-review", now())
    } else if (planning.state === "questions-open") store.move(planning.id, "final-review", now())
    else if (planning.state !== "final-review")
      throw new Error(`plan is ${planning.state}; the final pass follows the review`)
    const revision = store.revision(planning.id, planning.revision)!
    const body = PlanningBody.parse(JSON.parse(revision.body))
    const map = await this.deps.mapFor(input.directory)
    const id = randomUUID()
    this.maps.set(id, map)
    const selection: ReviewSelection = {
      agents: input.agents,
      parentSessionID: input.parentSessionID,
      directory: input.directory,
    }
    store.createReview({
      id,
      planningId: planning.id,
      revision: planning.revision,
      stage: input.stage,
      selectionJson: JSON.stringify(selection),
      createdAt: now(),
    })
    // No model: a draft path missing from the map is a finding of its own.
    for (const finding of pathCheck(body, map.paths, map.hash))
      store.addFinding({
        id: `${id}:${finding.id}`,
        planningId: planning.id,
        reviewId: id,
        runId: "path-check",
        source: "path-check",
        agentFindingId: finding.id,
        revision: planning.revision,
        draftId: finding.target.unit,
        unit: finding.target.unit,
        field: finding.target.field,
        severity: finding.severity,
        confidence: finding.confidence,
        body: JSON.stringify(finding),
      })
    for (const { agent } of input.agents)
      store.createRun(
        {
          id: randomUUID(),
          reviewId: id,
          agent,
          attempt: 1,
          sessionId: sessionID(),
          state: "starting",
          promptMessageId: messageID(),
          startedAt: now(),
          lastActivityAt: now(),
          maxGapMs: 0,
          mapHash: map.hash,
          mapTokens: map.tokens,
        },
        this.deps.completion
          ? { failureLimit: this.deps.completion.failureLimit(agent) }
          : undefined,
      )
    return store.review(id)!
  }

  /** Blocks until every agent has an outcome, then marks the review returned to this caller. */
  async run(reviewID: string, signal?: AbortSignal): Promise<ReviewResult> {
    this.live.add(reviewID)
    try {
      for (;;) {
        if (signal?.aborted) await this.cancel(reviewID, "cancelled")
        const review = await this.advance(reviewID)
        if (review.settledAt) break
        await this.sleep(signal)
      }
    } finally {
      this.live.delete(reviewID)
    }
    this.deps.store.updateReview(reviewID, { returnedAt: this.deps.now() })
    return this.result(reviewID)
  }

  private sleep(signal?: AbortSignal) {
    return new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer)
        signal?.removeEventListener("abort", finish)
        resolve()
      }
      const timer = setTimeout(finish, this.deps.pollMs ?? 1000)
      signal?.addEventListener("abort", finish, { once: true })
      if (signal?.aborted) finish()
    })
  }

  /** One step for every agent of the review; safe to call from `run` and `tick` at once. */
  advance(reviewID: string): Promise<ReviewRow> {
    const key = this.advancementKey(reviewID)
    const current = this.advancing.get(key)
    if (current) return current
    // Publish ownership before a host hook can re-enter cancellation or advancement.
    const next = Promise.resolve().then(() => this.advanceOnce(reviewID))
    this.advancing.set(key, next)
    const release = () => {
      if (this.advancing.get(key) === next) this.advancing.delete(key)
    }
    void next.then(release, release)
    return next
  }

  /** Reconcile only the active planning child that owns this native session. */
  async checkIdleSubmission(sessionID: string): Promise<boolean> {
    const reviewID = this.deps.store.reviewForActiveSession(sessionID)
    if (!reviewID) return false
    await this.advance(reviewID)
    return true
  }

  private async advanceOnce(reviewID: string): Promise<ReviewRow> {
    const { store } = this.deps
    const review = store.review(reviewID)
    if (!review || review.settledAt) return review!
    const agents = [...new Set(store.runs(reviewID).map((run) => run.agent))]
    const advanced = await Promise.allSettled(
      agents.map((agent) => this.advanceAgent(review, agent)),
    )
    const stopped = await this.stopCancelled(review)
    const failure = advanced.find((result) => result.status === "rejected")
    if (failure?.status === "rejected") throw failure.reason
    if (stopped && this.allSettled(reviewID)) this.settle(review)
    return store.review(reviewID)!
  }

  private latest(reviewID: string, agent: string) {
    return this.deps.store
      .runs(reviewID)
      .filter((run) => run.agent === agent)
      .sort((a, b) => a.attempt - b.attempt)
      .at(-1)!
  }

  private allSettled(reviewID: string): boolean {
    const runs = this.deps.store.runs(reviewID)
    return [...new Set(runs.map((run) => run.agent))].every((agent) => {
      const latest = this.latest(reviewID, agent)
      if (latest.state === "reviewed" || latest.state === "cancelled") return true
      return (
        latest.state === "failed" &&
        (latest.attempt >= 2 || latest.reason === PLANNING_COMPLETION_REMINDER_EXHAUSTED)
      )
    })
  }

  private async advanceAgent(review: ReviewRow, agent: string) {
    let run = this.latest(review.id, agent)
    try {
      if (
        run.state === "failed" &&
        run.attempt === 1 &&
        run.reason !== PLANNING_COMPLETION_REMINDER_EXHAUSTED
      ) {
        run = await this.retry(review, run)
      }
      if (run.state === "starting") await this.startRun(review, run)
      run = this.latest(review.id, agent)
      if (run.state === "starting" || run.state === "running") {
        this.deps.store.patchRun(run.id, { reason: null }, run.state)
        await this.observeRun(review, run)
      }
    } catch (error) {
      const current = this.deps.store.run(run.id)
      // A concurrent cancellation or completed child remains authoritative.
      if (
        !current ||
        current.state === "cancelled" ||
        current.state === "reviewed" ||
        this.latest(review.id, agent).id !== run.id
      )
        return
      const raw =
        error instanceof Error
          ? error.message
          : typeof error === "string"
            ? error
            : typeof error === "object" &&
                error !== null &&
                "message" in error &&
                typeof error.message === "string"
              ? error.message
              : "Planning host request failed"
      const reason = safeText(raw, privacyStats(), Number.MAX_SAFE_INTEGER)
      if (
        (current.state === "starting" || current.state === "running") &&
        !this.deps.store.patchRun(current.id, { reason }, current.state)
      )
        return
      // Keep the same child/input for uncertain admission. Return control instead of silently
      // holding the caller; the existing background participant can also recover the same run.
      throw new Error(
        `Planning review ${review.id}, ${agent}: ${reason}. Inspect session ${current.sessionId}, correct the reported cause, then call lz-plan-review with planningID ${review.planningId} and stage ${review.stage} to continue this review.`,
        { cause: error },
      )
    }
  }

  private async message(review: ReviewRow, run: RunRow): Promise<string> {
    const { store } = this.deps
    const selection = this.selection(review)
    const stored = store.revision(review.planningId, review.revision)!
    const body = PlanningBody.parse(JSON.parse(stored.body))
    const map = await this.map(selection.directory, review.id)
    const base = planningReviewMessage({
      planMarkdown: renderFullPlan(body, review.revision),
      source: `plan ${review.planningId} r${review.revision}`,
      mapText: map.text,
    })
    const tool = this.deps.completion?.tool(run.agent as AgentID)
    const completion = tool
      ? `\n\nWhen your review is complete, call ${tool} with your planning result as work. The tool checks it and then requires a self-evaluation packet — selfEvaluation with worked, wentWrong, struggled and recommendations, describing how this turn went; send it with the work or in the next call when the tool asks. Your review is recorded only when the tool reports it passed. Continue this turn until the tool says to end it; do not end the turn after plain text alone.`
      : ""
    if (run.attempt < 2) return base + completion
    const previous = store
      .runs(review.id)
      .find((other) => other.agent === run.agent && other.attempt === run.attempt - 1)
    return `${base}${completion}\n\nA previous attempt ended: ${previous?.reason ?? "unknown"}. ${tool ? "Use the assigned end tool." : "Reply with the JSON object only."}`
  }

  private async startRun(review: ReviewRow, run: RunRow) {
    const { host, store, now } = this.deps
    const selection = this.selection(review)
    const observed = await host.observe(run.sessionId!, run.promptMessageId ?? undefined)
    if (!observed.found)
      await host.create({
        id: run.sessionId!,
        parentID: selection.parentSessionID,
        agent: run.agent,
        ...(this.deps.model?.() ? { model: this.deps.model() } : {}),
        directory: selection.directory,
        title: this.deps.title(run.agent as AgentID, review.revision),
      })
    const managedCompletion = store.roleCompletion(run.id)
    // A restart can happen after native admission but before this process records
    // `prompted`. Reuse the exact pending/active/settled input rather than
    // admitting a duplicate turn. Missing is the only state that needs a send.
    const inputAlreadyAdmitted =
      Boolean(managedCompletion) &&
      observed.found &&
      observed.inputState !== undefined &&
      observed.inputState !== "missing" &&
      observed.inputState !== "superseded"
    if (!this.prompted.has(run.id)) {
      if (store.run(run.id)?.state !== "starting") return
      if (inputAlreadyAdmitted) return
      const text = await this.message(review, run)
      if (store.run(run.id)?.state !== "starting") return
      // advanceOnce reconciles cancelled children after either admission outcome. Its review
      // stays open until that native stop settles, including after a lost acknowledgement.
      await host.prompt({
        sessionID: run.sessionId!,
        messageID: run.promptMessageId!,
        text,
        directory: selection.directory,
      })
      if (store.run(run.id)?.state === "cancelled") return
      this.prompted.add(run.id)
      store.patchRun(run.id, { lastActivityAt: now() })
    }
  }

  private async retry(review: ReviewRow, failed: RunRow): Promise<RunRow> {
    const { store, now } = this.deps
    const next: RunRow = {
      id: randomUUID(),
      reviewId: review.id,
      agent: failed.agent,
      attempt: failed.attempt + 1,
      sessionId: sessionID(),
      state: "starting",
      promptMessageId: messageID(),
      startedAt: now(),
      lastActivityAt: now(),
      maxGapMs: 0,
      mapHash: failed.mapHash,
      mapTokens: failed.mapTokens,
    }
    store.createRun(
      next,
      this.deps.completion
        ? { failureLimit: this.deps.completion.failureLimit(failed.agent as AgentID) }
        : undefined,
    )
    return next
  }

  private async observeRun(review: ReviewRow, initial: RunRow) {
    const { host, store, now } = this.deps
    let run = initial
    // Reconcile the exact durable input assigned to this run. A session can be
    // reused, so session-level idle/outcome facts alone may belong to an older
    // prompt and must never settle this child.
    const observed = await host.observe(run.sessionId!, run.promptMessageId ?? undefined)
    if (!observed.found) {
      // A child that vanished before it ran is created again on the next step.
      if (run.state === "running")
        store.moveRun(run.id, "running", "failed", { reason: "session lost", endedAt: now() })
      return
    }
    if (run.state === "starting") {
      if (observed.busyAt === undefined || observed.busyAt < run.startedAt) return
      store.moveRun(run.id, "starting", "running")
      run = { ...run, state: "running" }
    }
    const managedCompletion = store.roleCompletion(run.id)
    if (managedCompletion && observed.inputState === "missing") {
      const completion = managedCompletion
      if (
        completion &&
        completion.sessionID === run.sessionId &&
        completion.inputID === run.promptMessageId &&
        completion.routeState !== "passed" &&
        completion.routeState !== "failed"
      )
        await this.retryCompletionPrompt(review, run)
      return
    }
    if (managedCompletion && observed.inputState === "pending") return
    if (managedCompletion && observed.inputState === "active") return
    if (managedCompletion && observed.inputState === "superseded") {
      store.moveRun(run.id, "running", "failed", {
        endedAt: now(),
        reason: "planning input was superseded before its completion was observed",
      })
      return
    }
    // Progress is recorded for the planning report; it decides nothing.
    if (this.seenUpdate.get(run.id) !== observed.updatedAt) {
      this.seenUpdate.set(run.id, observed.updatedAt)
      const gap = now() - (run.lastActivityAt ?? run.startedAt)
      store.patchRun(run.id, {
        lastActivityAt: now(),
        maxGapMs: Math.max(run.maxGapMs ?? 0, gap),
      })
      run = { ...run, lastActivityAt: now() }
    }
    const done =
      (observed.inputState === undefined || observed.inputState === "settled") &&
      observed.outcome !== undefined &&
      observed.busyAt !== undefined &&
      observed.idleAt !== undefined &&
      observed.idleAt >= observed.busyAt
    if (done) await this.finish(review, run, observed.outcome!)
  }

  private async finish(
    review: ReviewRow,
    run: RunRow,
    outcome: "succeeded" | "failed" | "interrupted",
  ) {
    const { host, store, now } = this.deps
    const ended = { endedAt: now(), durationMs: now() - run.startedAt }
    if (outcome !== "succeeded") {
      store.moveRun(run.id, "running", "failed", { ...ended, reason: outcome })
      return
    }
    const completion = store.roleCompletion(run.id)
    if (completion) {
      if (completion.routeState !== "passed" && completion.routeState !== "failed") {
        await this.remindCompletion(review, run)
        return
      }
      if (completion.routeState === "failed") {
        store.moveRun(run.id, "running", "failed", {
          ...ended,
          reason: completion.feedback ?? "planning completion failed",
        })
        return
      }
      try {
        const usage = await host.reply(run.sessionId!)
        const result = parsePlanningResult(
          typeof completion.work === "string" ? completion.work : JSON.stringify(completion.work),
        )
        if (result.agent !== run.agent) throw new Error(`reply is from ${result.agent}`)
        store.moveRun(run.id, "running", "reviewed", {
          ...ended,
          rawReply: JSON.stringify(result),
          ...(usage
            ? {
                inputTokens: usage.inputTokens,
                outputTokens: usage.outputTokens,
                cacheReadTokens: usage.cacheReadTokens,
                ...(usage.model ? { modelJson: JSON.stringify(usage.model) } : {}),
              }
            : {}),
        })
      } catch (error) {
        store.moveRun(run.id, "running", "failed", {
          ...ended,
          reason: `malformed completion: ${error instanceof Error ? error.message : String(error)}`,
        })
      }
      return
    }
    const reply = await host.reply(run.sessionId!)
    if (!reply) {
      store.moveRun(run.id, "running", "failed", { ...ended, reason: "no reply" })
      return
    }
    const facts = {
      ...ended,
      rawReply: reply.text,
      inputTokens: reply.inputTokens,
      outputTokens: reply.outputTokens,
      cacheReadTokens: reply.cacheReadTokens,
      ...(reply.model ? { modelJson: JSON.stringify(reply.model) } : {}),
    }
    if (reply.finish === "length") {
      store.moveRun(run.id, "running", "failed", { ...facts, reason: "truncated" })
      return
    }
    try {
      const result = parsePlanningResult(reply.text)
      if (result.agent !== run.agent) throw new Error(`reply is from ${result.agent}`)
      store.moveRun(run.id, "running", "reviewed", {
        ...facts,
        reason: result.status === "not-run" ? result.reason : null,
      })
    } catch (error) {
      store.moveRun(run.id, "running", "failed", {
        ...facts,
        reason: `malformed: ${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }

  /** A settled child that skipped its end tool gets one same-session reminder. */
  private async remindCompletion(review: ReviewRow, run: RunRow) {
    const { store, host, now } = this.deps
    if (!run.sessionId || !run.promptMessageId) return
    const current = store.roleCompletion(run.id)
    if (!current || current.sessionID !== run.sessionId || current.inputID !== run.promptMessageId)
      return
    if (current.reminderCount >= 1) {
      store.moveRun(run.id, "running", "failed", {
        endedAt: now(),
        durationMs: now() - run.startedAt,
        reason: PLANNING_COMPLETION_REMINDER_EXHAUSTED,
      })
      return
    }
    const nextInput = messageID()
    const text = await this.message(review, run)
    try {
      store.rebindPlanningInput(run.id, run.sessionId, run.promptMessageId, nextInput)
    } catch (error) {
      // A concurrent idle observer may have won the same-session rebind. Its
      // CAS is authoritative; keep that reminder instead of failing the run.
      const currentRun = store.run(run.id)
      const currentCompletion = store.roleCompletion(run.id)
      if (
        currentRun?.sessionId === run.sessionId &&
        currentRun.promptMessageId !== run.promptMessageId &&
        currentCompletion?.inputID === currentRun.promptMessageId
      )
        return
      store.moveRun(run.id, "running", "failed", {
        endedAt: now(),
        durationMs: now() - run.startedAt,
        reason: error instanceof Error ? error.message : String(error),
      })
      return
    }
    const rebound = store.roleCompletion(run.id)
    if (!rebound || rebound.sessionID !== run.sessionId || rebound.inputID !== nextInput) {
      store.moveRun(run.id, "running", "failed", {
        endedAt: now(),
        durationMs: now() - run.startedAt,
        reason: "planning completion binding could not be recovered",
      })
      return
    }
    store.patchRun(run.id, { lastActivityAt: now(), reason: null })
    await host.prompt({
      sessionID: run.sessionId,
      messageID: nextInput,
      text: `${text}\n\nYour previous turn settled without the required completion call. Submit the result through the end tool now; do not answer with plain text only.`,
      directory: this.selection(review).directory,
    })
  }

  /** Retry an unacknowledged reminder without creating a second durable input. */
  private async retryCompletionPrompt(review: ReviewRow, run: RunRow) {
    if (!run.sessionId || !run.promptMessageId) return
    await this.deps.host.prompt({
      sessionID: run.sessionId,
      messageID: run.promptMessageId,
      text: `${await this.message(review, run)}\n\nThe previous completion reminder was not admitted. Submit the result through the end tool now.`,
      directory: this.selection(review).directory,
    })
    this.deps.store.patchRun(run.id, { lastActivityAt: this.deps.now(), reason: null })
  }

  /** Stores each reviewed agent's findings and questions, once, with the revision they reviewed. */
  private settle(review: ReviewRow) {
    const { store, now } = this.deps
    const stored = store.revision(review.planningId, review.revision)!
    const drafts = new Set(
      PlanningBody.parse(JSON.parse(stored.body)).tasks.map((task) => task.draftID),
    )
    const findings: FindingRow[] = []
    const questions: QuestionRow[] = []
    for (const agent of this.selection(review).agents.map((entry) => entry.agent)) {
      const run = this.latest(review.id, agent)
      if (run.state !== "reviewed" || !run.rawReply) continue
      const result = parsePlanningResult(run.rawReply)
      for (const finding of result.findings)
        findings.push({
          id: `${run.id}:${finding.id}`,
          planningId: review.planningId,
          reviewId: review.id,
          runId: run.id,
          source: agent,
          agentFindingId: finding.id,
          revision: review.revision,
          draftId: drafts.has(finding.target.unit) ? finding.target.unit : null,
          unit: finding.target.unit,
          field: finding.target.field,
          severity: finding.severity,
          confidence: finding.confidence,
          body: JSON.stringify(finding),
        })
      for (const question of result.questions)
        questions.push({
          id: `${run.id}:${question.id}`,
          planningId: review.planningId,
          reviewId: review.id,
          source: agent,
          agentQuestionId: question.id,
          revision: review.revision,
          findingId: question.relatedFinding ? `${run.id}:${question.relatedFinding}` : null,
          weight: question.weight,
          body: JSON.stringify(question),
        })
    }
    store.settleReview({
      reviewID: review.id,
      planningID: review.planningId,
      now: now(),
      findings,
      questions,
      ...(review.stage === "review"
        ? { from: "in-review" as const, to: "questions-open" as const }
        : {}),
    })
    this.maps.delete(review.id)
    this.hostErrorNotices.delete(review.id)
  }

  /**
   * `cancelled` records the child's final result and forbids further launch. The review's
   * existing unsettled row retains its native stop obligation until current input/activity
   * settles. Neither a late admission nor a failed stop can turn that intent into success.
   */
  async cancel(reviewID: string, reason: string): Promise<void> {
    const { store, now } = this.deps
    const review = store.review(reviewID)
    if (!review) return
    for (const agent of new Set(store.runs(reviewID).map((run) => run.agent))) {
      const latest = this.latest(reviewID, agent)
      if (latest.state === "starting" || latest.state === "running") {
        store.moveRun(latest.id, latest.state, "cancelled", { reason, endedAt: now() })
      } else if (latest.state === "failed" && latest.attempt === 1) {
        // The retry that would have followed never starts.
        store.createRun({
          ...latest,
          id: randomUUID(),
          attempt: 2,
          sessionId: null,
          state: "cancelled",
          reason,
          startedAt: now(),
          endedAt: now(),
        })
      }
    }
    const stopped = await this.stopCancelled(review)
    // An in-flight create/prompt may itself be awaiting this cancellation. Do not join it or
    // settle ahead of its admission; advanceOnce will reconcile its current cancelled children.
    if (!this.advancing.has(this.advancementKey(reviewID)) && stopped && this.allSettled(reviewID))
      this.settle(review)
  }

  private async stopCancelled(review: ReviewRow): Promise<boolean> {
    const { store, host } = this.deps
    const cancelled = [...new Set(store.runs(review.id).map((run) => run.agent))]
      .map((agent) => this.latest(review.id, agent))
      .filter((run) => run.state === "cancelled")
    const results = await Promise.allSettled(
      cancelled.map(async (run) => {
        const reason = run.reason?.split("\nNative stop:")[0] ?? "cancelled"
        try {
          const stopped =
            !run.sessionId ||
            !run.promptMessageId ||
            (await host.stop(run.sessionId, run.promptMessageId))
          store.patchRun(
            run.id,
            {
              reason: stopped
                ? reason
                : `${reason}\nNative stop: waiting for its execution to settle`,
            },
            "cancelled",
          )
          return stopped
        } catch (error) {
          const detail = safeText(
            error instanceof Error ? error.message : String(error),
            privacyStats(),
            Number.MAX_SAFE_INTEGER,
          )
          store.patchRun(run.id, { reason: `${reason}\nNative stop: ${detail}` }, "cancelled")
          throw new Error(
            `Planning review ${review.id}: could not stop cancelled child ${run.sessionId} (input ${run.promptMessageId}): ${detail}. Its open review retries this native stop in the background. An abandoned plan can retry now with lz-plan-draft abandon for planningID ${review.planningId}.`,
            { cause: error },
          )
        }
      }),
    )
    const failure = results.find((result) => result.status === "rejected")
    if (failure?.status === "rejected") {
      await this.notifyHostError(review, failure.reason)
      throw failure.reason
    }
    return results.every((result) => result.status === "fulfilled" && result.value)
  }

  /** Cancels every open review of a plan: it was abandoned or tasked. */
  async cancelForPlanning(planningID: string, reason: string): Promise<void> {
    const failures: unknown[] = []
    for (const review of this.deps.store.reviews(planningID))
      if (!review.settledAt)
        await this.cancel(review.id, reason).catch((error: unknown) => failures.push(error))
    if (failures.length) throw failures[0]
  }

  private async notifyHostError(review: ReviewRow, error: unknown) {
    const text =
      error instanceof Error
        ? error.message
        : "Planning review could not advance; inspect its recorded error and continue with lz-plan-review."
    let notice = this.hostErrorNotices.get(review.id)
    if (notice?.text !== text) {
      notice = { text, id: messageID(), sent: false }
      this.hostErrorNotices.set(review.id, notice)
    }
    if (notice.sent) return
    await this.deps
      .notify(
        this.selection(review).parentSessionID,
        notice.id,
        `[lz-notice kind=planning-review plan=${review.planningId} v=${review.revision}]\n${text}`,
      )
      .then(() => {
        notice.sent = true
      })
      .catch(() => undefined)
  }

  /** Advances open reviews no live caller holds, and reports each settled one once. */
  async tick(): Promise<void> {
    const { store, now, notify } = this.deps
    // Nothing open and nothing to report: one probe and stop.
    if (!store.hasOpenReviewWork()) return
    for (const review of store.unsettledReviews()) {
      if (this.live.has(review.id)) continue
      try {
        await this.advance(review.id)
        this.hostErrorNotices.delete(review.id)
      } catch (error) {
        await this.notifyHostError(review, error)
      }
    }
    for (const review of store.reviewsToNotify()) {
      if (this.live.has(review.id)) continue
      if (!store.claimNotice(review.id, now())) continue
      const result = this.result(review.id)
      const s = result.summary
      const text = [
        `[lz-notice kind=planning-review plan=${review.planningId} v=${review.revision}]`,
        `The ${review.stage} of plan r${review.revision} finished while you were away: ${s.agents} agents${
          s.notRun ? ` (${s.notRun} not run)` : ""
        }, ${Object.values(s.findings).reduce((a, b) => a + b, 0)} findings, ${s.ownerQuestions} questions.`,
        result.breakdown,
      ].join("\n")
      await notify(this.selection(review).parentSessionID, reviewNoticeID(review.id), text).catch(
        () => undefined,
      )
    }
  }

  /** The review as the tool returns it, built from stored rows only. */
  result(reviewID: string): ReviewResult {
    const { store } = this.deps
    const review = store.review(reviewID)!
    const selection = this.selection(review)
    const findings = store.findings(review.planningId).filter((f) => f.reviewId === reviewID)
    const questions = store.questions(review.planningId).filter((q) => q.reviewId === reviewID)
    const agents = selection.agents.map(({ agent }) => {
      const runs = store
        .runs(reviewID)
        .filter((run) => run.agent === agent)
        .sort((a, b) => a.attempt - b.attempt)
      const latest = runs.at(-1)!
      const bySeverity = emptySeverities()
      for (const finding of findings)
        if (finding.source === agent && finding.severity && finding.severity in bySeverity)
          bySeverity[finding.severity as FindingSeverity]++
      const reviewed = latest.state === "reviewed" && !latest.reason
      return {
        agent,
        status: reviewed ? ("reviewed" as const) : ("not-run" as const),
        ...(!reviewed && latest.reason ? { reason: latest.reason } : {}),
        attempts: runs.filter((run) => run.sessionId).length,
        tokens: runs.reduce(
          (sum, run) => sum + (run.inputTokens ?? 0) + (run.outputTokens ?? 0),
          0,
        ),
        durationMs: runs.reduce((sum, run) => sum + (run.durationMs ?? 0), 0),
        bySeverity,
      }
    })
    const severities = emptySeverities()
    for (const finding of findings)
      if (finding.severity && finding.severity in severities)
        severities[finding.severity as FindingSeverity]++
    const cost = runsCost(store.runs(reviewID), this.deps.price)
    const summary: ReviewSummary = {
      agents: agents.length,
      notRun: agents.filter((agent) => agent.status === "not-run").length,
      findings: severities,
      ownerQuestions: questions.length,
      tokens: agents.reduce((sum, agent) => sum + agent.tokens, 0),
      ...(cost === undefined ? {} : { costUSD: cost }),
    }
    const stored = store.revision(review.planningId, review.revision)!
    const body = PlanningBody.parse(JSON.parse(stored.body))
    return {
      reviewID,
      planningID: review.planningId,
      revision: review.revision,
      stage: review.stage,
      agents,
      findings,
      questions,
      summary,
      breakdown: renderBreakdown({
        body,
        revision: review.revision,
        validation: JSON.parse(stored.validation) as Validation,
        planningID: review.planningId,
        projectID: store.planning(review.planningId)!.projectKey,
        review: summary,
      }),
    }
  }
}
