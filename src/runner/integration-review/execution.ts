import { taskHandoffBrief } from "../task-handoff-brief.ts"
import {
  finishedSubmissionInput,
  assignedSubmissionInput,
  submissionReply,
} from "../task-completion.ts"
import { taskPhaseAction, taskPhaseSessionActor } from "../lifecycle-machines.ts"
import { taskSessionTitle } from "../session-title.ts"
import { assignTaskPhase, releaseTaskPhase, taskPhase, unsettledReviewIDs } from "../task-phase.ts"
import { nativeSessionHasActivity } from "../host.ts"
import { changeReviewModel } from "./model-change.ts"
import { cancelledSharedSources } from "../plan-shared-sources.ts"
import { existsSync } from "node:fs"
import { ModelMappingStore } from "../../models/mapping-store.ts"
import { runbook } from "../../guidance/index.ts"
import type { DelegatedAgentCapacity } from "../delegated-agent-capacity.ts"
import type { EffectReconciliation } from "../effect-reconciliation.ts"
import { hostMessageByID } from "../host-reads.ts"
import type { HostSession } from "../host.ts"
import type { RuntimeCore } from "../runtime-core.ts"
import { errorText, messageID, sessionID } from "../runtime-helpers.ts"
import type { RuntimeJournal } from "../runtime-journal.ts"
import { sameNativeModel } from "../model-route.ts"
import { ModelPolicy } from "../schema.ts"
import type { EffectRow } from "../store.ts"
import { canonicalProjectWorktreePath } from "../workspace-location.ts"
import {
  IntegrationReviewInput,
  IntegrationReviewReportInputSchema,
  integrationReviewActions,
  type IntegrationReviewRecord,
} from "./contract.ts"
import { mergeReviewReport, reviewReportProblems } from "./report.ts"
import { prepareIntegrationReview } from "./stage.ts"
import { IntegrationReviewStore, reviseReview, stageReview } from "./store.ts"
import { completionJevPrompt, type CompletionJevJudge } from "../completion-jev.ts"
import { reviewWorkChanged, submitRoutedReview } from "./routed-report.ts"

const WORKTREE_KIND = "integration-review-worktree"
const RUNTIME_ACTOR = "lazers-runtime"

type WorktreePayload = { reviewID: string; round: number; workspace: string; base: string }

type Deps = {
  capacity: DelegatedAgentCapacity
  effect: RuntimeJournal["effect"]
  supersedeEffect: RuntimeJournal["supersedeEffect"]
  outcome: RuntimeJournal["outcome"]
  reconcileWorktreeEffect: EffectReconciliation["reconcileWorktreeEffect"]
  validArchitect: (session: HostSession | null | undefined) => session is HostSession
}

const title = (review: IntegrationReviewRecord) => `LAZERS Auditor integration review ${review.id}`

const slotCall = (review: IntegrationReviewRecord) =>
  `integration-review:${review.id}:${review.round}`

export async function observeReviewSettlement(
  store: RuntimeCore["store"],
  host: RuntimeCore["host"],
  review: IntegrationReviewRecord,
  onStopped?: (review: IntegrationReviewRecord) => void,
) {
  const session = review.sessionID
    ? await host.session(review.sessionID, { messages: true }).catch(() => undefined)
    : null
  if (session === undefined || (session && reviewTurnUnsettled(review, session))) return
  const edited =
    review.state === "reported" &&
    review.completion?.routeState === "passed" &&
    (await reviewWorkChanged(review).catch(() => true))
  store.atomic((db) => {
    const current = new IntegrationReviewStore(store.repository).get(review.id)
    if (!current || current.version !== review.version) return
    if (["superseded", "rejected", "landed"].includes(current.state)) {
      releaseTaskPhase(db, review.id)
      return
    }
    if (current.state !== "reported") return
    if (
      edited ||
      (host.completionInput &&
        (!session ||
          session.outcome !== "succeeded" ||
          session.turn?.inputID !== current.promptID ||
          session.turn?.state !== "completed"))
    ) {
      // Landing may observe this first. The scheduler owns the recovery notice.
      if (!onStopped) return
      const stopped = reviseReview(
        store,
        current.id,
        { actor: RUNTIME_ACTOR, event: "stopped", now: Date.now() },
        () => ({
          state: "stopped",
          detail: edited
            ? "The reviewed worktree changed or became unavailable before the Auditor turn settled. Resume the review to check the current work."
            : "The reported Auditor round did not settle successfully on its assigned input. Resume the review using its retained report.",
        }),
      )
      if (stopped) onStopped(stopped)
      return
    }
    for (const id of current.taskIDs) {
      const assignment = taskPhase(db, id)
      if (assignment?.operation_id === review.id && assignment.phase === "settling")
        assignTaskPhase(db, review.planID, id, "decision", review.id, current.architectSessionID)
    }
  })
}
export function reviewTurnUnsettled(review: IntegrationReviewRecord, session: HostSession) {
  return (
    nativeSessionHasActivity(session) ||
    (session.turn?.state === "pending" &&
      (session.turn.inputID === review.promptID ||
        (review.promptID !== null &&
          session.turn.restartInputs?.includes(review.promptID) === true)))
  )
}

function reviewPrompt(
  review: IntegrationReviewRecord,
  shared: ReturnType<typeof cancelledSharedSources>,
) {
  return [
    "Conduct a fresh adversarial review of this staged integration candidate.",
    `Review ${review.id}, round ${review.round}. Plan ${review.planID}; ${review.scope} scope.`,
    `Target branch ${review.targetBranch}. Reviewed range ${review.baselineHead}..${review.candidateHead}.`,
    `Review worktree: ${review.workspace}`,
    `Participants:\n${JSON.stringify(review.participants, null, 2)}`,
    ...(shared.length
      ? [
          "Cancelled shared tasks retain their existing checkout changes. Review the complete shared candidate, including retained changes outside surviving task scopes. Cancellation is not a request to finish the cancelled task.",
          ...shared.map(
            (source) =>
              `Cancelled task ${source.taskID}; attempt ${source.attemptID}; shared checkout ${source.workspace}; starting commit ${source.startingCommit}.`,
          ),
        ]
      : []),
    `Architect's staging reason: ${review.reason}`,
    ...(review.instructions
      ? [`Architect's instructions for this round: ${review.instructions}`]
      : []),
    `Declared task and combined checks:\n${JSON.stringify(review.checks, null, 2)}`,
    review.report
      ? `Prior report. Its findings and fixes stay recorded; report what changes, and rerun affected checks:\n${JSON.stringify(review.report, null, 2)}${review.problems.length ? `\nIncomplete because:\n- ${review.problems.join("\n- ")}` : ""}`
      : "This is the initial code review. The listed runtime receipts cover the staged commit.",
    "Inspect the code and its behavior, not just the prior report. Keep work in this review worktree. Append fix commits; never rewrite, amend or rebase history.",
    "Use the listed runtime receipts when the final commit is the staged commit. The runtime accounts for those checks automatically. For remaining checks, cover each participant and the combined scope when they declare checks. Account for other uncovered checks with an omission reason or as uncertain. Report results for commands you run, and check behavior affected by your fixes.",
    ...(review.completion
      ? [
          ["awaiting_packet", "judging"].includes(review.completion.routeState)
            ? "The committed report passed mechanical checks. Submit its self-evaluation packet now through lz-report-integration-review."
            : "Submit the committed findings, check coverage and evidence through lz-report-integration-review.",
          `When the tool asks for selfEvaluation, submit worked, wentWrong, struggled and recommendations. ${completionJevPrompt("integrationAudit")} The failure limit for this turn is ${review.completion.failureLimit}. End when instructed.`,
        ]
      : [
          "Finish by calling lz-report-integration-review with your committed report. Correct any mechanical failure it returns and end the turn when instructed.",
        ]),
  ].join("\n\n")
}

/**
 * A managed Auditor review round. Commands only record what the Architect asked for; every
 * scheduler tick advances a running round from what the journal and the host show, so a reload
 * resumes it: worktree, slot, session, prompt, then the typed report or the end of the turn.
 */
export class IntegrationReviewExecution {
  private readonly reviews: IntegrationReviewStore
  private jevJudge: CompletionJevJudge | undefined
  private readonly pendingReports = new Map<string, ReturnType<typeof submitRoutedReview>>()

  constructor(
    private readonly core: RuntimeCore,
    private readonly deps: Deps,
  ) {
    this.reviews = new IntegrationReviewStore(core.store.repository)
  }

  private get store() {
    return this.core.store
  }

  /** Installed by the plugin after its configured decision transport is available. */
  setJevJudge(judge: CompletionJevJudge | undefined) {
    this.jevJudge = judge
  }

  private response(reviewID: string) {
    const review = this.reviews.get(reviewID)
    if (!review) throw new Error("Integration review not found")
    return {
      status: `review-${review.state}`,
      review,
      actions: integrationReviewActions(review.state),
    }
  }

  async execute(raw: unknown, caller: string) {
    const input = IntegrationReviewInput.parse(raw)
    if (!this.deps.validArchitect(await this.core.host.session(caller)))
      throw new Error("A live Architect session of this project must control integration review")
    if (input.action === "inspect") {
      const response = this.response(input.reviewID)
      return { ...response, history: this.reviews.history(response.review) }
    }
    const request = { integrationReview: input, caller }
    const prior = this.store.priorCommand<{ reviewID: string }>(input.requestID, request)
    if (prior) return this.response(prior.reviewID)
    if (input.action === "change-model")
      return changeReviewModel(this.core, input, caller, this.deps.validArchitect)
    if (input.action === "stage") return this.stage(input, caller, request)
    if (input.action === "reject") return this.reject(input, caller, request)
    return this.begin(input, caller, request)
  }

  private async stage(
    input: Extract<IntegrationReviewInput, { action: "stage" }>,
    caller: string,
    request: unknown,
  ) {
    const prepared = await prepareIntegrationReview(this.store, this.core.projectID, input)
    let superseded: IntegrationReviewRecord[] = []
    const { reviewID } = this.store.command(input.requestID, request, () => {
      const plan = this.store.plan(prepared.planID)
      if (!plan) throw new Error("The review plan no longer exists")
      const staged = stageReview(
        this.store,
        {
          ...prepared,
          architectSessionID: plan.owner,
        },
        this.core.now(),
        caller,
      )
      superseded = staged.superseded
      return { reviewID: staged.review.id }
    })
    for (const review of superseded) await this.settleSession(review)
    return { ...this.response(reviewID), guidance: runbook("integration-review") }
  }

  private async reject(
    input: Extract<IntegrationReviewInput, { action: "reject" }>,
    caller: string,
    request: unknown,
  ) {
    const { reviewID } = this.store.command(input.requestID, request, () => {
      this.revise(input.reviewID, caller, "rejected", (current) => {
        this.assertAction(current, "reject")
        return { state: "rejected", detail: input.reason }
      })
      return { reviewID: input.reviewID }
    })
    await this.settleSession(this.reviews.get(reviewID)!)
    return this.response(reviewID)
  }

  /** Start or resume: allocates the round's session, route and prompt; the tick does the rest. */
  private async begin(
    input: Extract<IntegrationReviewInput, { action: "start" | "resume" }>,
    caller: string,
    request: unknown,
  ) {
    const review = this.response(input.reviewID).review
    const previous = this.store.read(
      (db) =>
        new Set(
          review.taskIDs
            .map((id) => taskPhase(db, id))
            .filter((a) => a?.phase === "retiring" || a?.phase === "settling")
            .map((a) => a!.operation_id!),
        ),
    )
    for (const id of previous) await this.observePhaseSettlement(id)
    // A prior decision may have been rebound after its Architect disappeared.
    // Operating this review from a different chat never transfers that binding.
    const boundArchitect = () =>
      this.store.read((db) => {
        const assignment = taskPhase(db, review.taskIDs[0]!)
        return assignment?.operation_id === review.id &&
          ["auditWaiting", "decision"].includes(assignment.phase)
          ? (assignment.session_id ?? review.architectSessionID)
          : review.architectSessionID
      })
    const architectSessionID = boundArchitect()
    const session = review.sessionID ? await this.core.host.session(review.sessionID) : null
    const workspace = review.workspace && existsSync(review.workspace) ? review.workspace : null
    if (session && reviewTurnUnsettled(review, session))
      throw new Error("Wait for the assigned Auditor turn to settle before starting another round")
    const usable = Boolean(
      session &&
      (!session.parentID || session.parentID === architectSessionID) &&
      workspace &&
      (await this.reusableSession(review, session, workspace)),
    )
    // A session keeps its route; a replacement uses the current Auditor assignment.
    const model = usable ? review.model : await this.auditorRoute()
    this.store.command(input.requestID, request, () => {
      this.revise(
        input.reviewID,
        caller,
        input.action === "start" ? "started" : "resumed",
        (current) => {
          this.assertAction(current, input.action)
          if (current.version !== review.version || boundArchitect() !== architectSessionID)
            throw new Error("The review changed while this round was prepared; inspect it")
          return {
            state: "running",
            architectSessionID,
            round: current.round + 1,
            workspace,
            sessionID: usable ? current.sessionID : sessionID(),
            promptID: messageID(),
            promptSent: false,
            model,
            instructions: input.action === "resume" ? input.reason : null,
            detail: null,
            completion: this.core.host.completionInput
              ? {
                  routeState: "awaiting_work",
                  failureCount: 0,
                  failureLimit: this.core.completionFailureLimit?.("auditor") ?? 5,
                }
              : null,
          }
        },
      )
      return { reviewID: input.reviewID }
    })
    return this.response(input.reviewID)
  }

  /**
   * The review's own live Auditor on the same route (native readback reports an omitted effort as
   * its explicit default), in its worktree or still where native creation put it: a child starts
   * at its parent's location, and the prompt moves it into the worktree.
   */
  private async reusableSession(
    review: IntegrationReviewRecord,
    session: HostSession,
    workspace: string,
  ) {
    if (
      session.archived ||
      session.agent !== "auditor" ||
      session.metadata?.lazersIntegrationReviewID !== review.id ||
      !sameNativeModel(session.model, review.model)
    )
      return false
    if (session.directory === workspace) return true
    if (!session.parentID) return false
    const parent = await this.core.host.session(session.parentID)
    return parent?.directory === session.directory
  }

  /** `lz-report-integration-review`: the review session's own typed report. */
  async report(
    raw: unknown,
    caller: string,
    assistantID?: string,
    callID?: string,
    signal?: AbortSignal,
  ) {
    const submitted = IntegrationReviewReportInputSchema.parse(raw)
    const review = this.reviews.forSession(caller)
    const open = (record: IntegrationReviewRecord) =>
      record.sessionID === caller && ["running", "reported", "stopped"].includes(record.state)
    if (!review || !open(review))
      throw new Error("No open integration review belongs to this session; end your turn")
    const native = assistantID
      ? await this.core.host.completionInput?.(caller, assistantID)
      : undefined
    if (this.core.host.completionInput && !assignedSubmissionInput(native, review.promptID))
      throw new Error("Submit this review from the assigned Auditor round")
    if (review.state === "running" && !review.promptSent && !(await this.promptSeen(review)))
      throw new Error("The Architect requested a new round; end this turn and wait for its prompt")
    if (review.completion) {
      if (!native || !assistantID || !callID)
        throw new Error("The review requires the assigned native tool invocation")
      const key = { operationID: review.id, inputID: native.inputID, assistantID, callID }
      const id = JSON.stringify(key)
      const pending = this.pendingReports.get(id)
      if (pending) return pending
      const result = submitRoutedReview(
        this.store,
        review,
        submitted,
        key,
        this.jevJudge,
        async () => (await this.core.host.completionInput?.(caller, assistantID))?.inputID,
        (updated) => this.notify(updated),
        () => this.core.now(),
        signal,
      ).finally(() => this.pendingReports.delete(id))
      this.pendingReports.set(id, result)
      return result
    }
    if (!("finalCommit" in submitted)) throw new Error("Submit the full integration review report")
    const report = mergeReviewReport(review.report, submitted)
    const { problems, validation } = await reviewReportProblems(review, report)
    const feedback = submissionReply(validation[0])
    const retry = native && feedback.status === "failed"
    this.store.atomic(() => {
      const updated = this.revise(
        review.id,
        caller,
        retry ? "report-feedback" : "reported",
        (current) =>
          open(current) && current.version === review.version
            ? {
                ...(retry && current.state === "running"
                  ? {}
                  : { state: retry ? "running" : "reported" }),
                ...(native ? { promptID: native.inputID } : {}),
                report,
                problems,
                finalCommit: report.finalCommit,
                promptSent: true,
                detail: null,
              }
            : undefined,
      )
      if (!updated) throw new Error("The integration review moved on; end your turn")
      if (!retry) this.notify(updated)
    })
    return {
      ...feedback,
      status: (native ? retry : problems.length) ? "report-incomplete" : "report-complete",
      problems,
      next: retry
        ? feedback.next
        : "End this turn. The Architect receives the settled audit verdict.",
    }
  }

  /** One pass over every review that can move. Called first in a tick, before plans are stepped. */
  async advanceAll(fence: number) {
    this.restoreUpgradeReviews(fence)
    for (const review of this.reviews.needingAdvance())
      try {
        await this.advance(review, fence)
      } catch (error) {
        if (errorText(error).includes("Stale scheduler fence")) throw error
        // An unreadable host changes nothing; the next tick observes it again.
        this.store.recordOnce(
          review.planID,
          review.taskID,
          "INTEGRATION_REVIEW_OBSERVATION_FAILED",
          {
            reviewID: review.id,
            error: errorText(error).slice(0, 300),
          },
        )
      }
    for (const reviewID of unsettledReviewIDs(this.store))
      await this.observePhaseSettlement(reviewID)
  }

  private restoreUpgradeReviews(fence: number) {
    this.store.fencedAtomic(this.core.owner, fence, (db) => {
      const query = db.query<
        { review_id: string },
        [string, string]
      >(`SELECT u.review_id FROM runner_phase_upgrade_reviews u
        JOIN runner_plans p ON p.id=u.plan_id WHERE p.project_directory=? AND u.review_id>? ORDER BY u.review_id LIMIT 64`)
      let after = ""
      for (;;) {
        const page = query.all(this.store.repository.projectDirectory, after)
        for (const { review_id } of page) {
          after = review_id
          const review = this.reviews.get(review_id)
          if (review && ["running", "reported", "stopped"].includes(review.state)) {
            if (
              review.taskIDs.some((id) => {
                const owner = taskPhase(db, id)
                return owner && owner.phase !== "available" && owner.operation_id !== review.id
              })
            )
              continue
            const phase =
              review.state === "running"
                ? review.promptSent
                  ? "audit"
                  : "auditAssigned"
                : review.state === "reported"
                  ? "settling"
                  : "auditWaiting"
            for (const id of review.taskIDs)
              assignTaskPhase(
                db,
                review.planID,
                id,
                phase,
                review.id,
                phase === "auditWaiting" ? review.architectSessionID : review.sessionID,
              )
          }
          db.query("DELETE FROM runner_phase_upgrade_reviews WHERE review_id=?").run(review_id)
        }
        if (page.length < 64) break
      }
    })
  }

  private async observePhaseSettlement(reviewID: string) {
    const review = this.reviews.get(reviewID)
    if (review)
      await observeReviewSettlement(this.store, this.core.host, review, (stopped) =>
        this.notify(stopped),
      )
  }

  private ownsAuditorTurn(review: IntegrationReviewRecord, forPrompt = false) {
    if (forPrompt && this.reviews.get(review.id)?.promptID !== review.promptID) return false
    return this.store.read((db) =>
      review.taskIDs.every((id) => {
        const assignment = taskPhase(db, id)
        const action = taskPhaseAction(assignment?.phase)
        return (
          assignment?.operation_id === review.id &&
          assignment.session_id === review.sessionID &&
          taskPhaseSessionActor(assignment?.phase) === "auditor" &&
          (action === "promptAuditor" || (!forPrompt && action === "observeAuditor"))
        )
      }),
    )
  }

  private async advance(review: IntegrationReviewRecord, fence: number) {
    if (review.state !== "running") return this.settle(review, fence)
    if (this.store.plan(review.planID)?.state === "cancelled") return this.settle(review, fence)
    if (!this.ownsAuditorTurn(review)) return
    let prepared = await this.ensureWorktree(review, fence)
    if (!prepared?.sessionID || !prepared.promptID) return
    const session = await this.core.host.session(prepared.sessionID, { messages: true })
    if (session?.archived) return this.stop(prepared, "The Auditor session was archived", fence)
    if (!session && prepared.promptSent)
      return this.stop(prepared, "The Auditor session no longer exists", fence)
    const seen = session ? await this.promptSeen(prepared, session) : false
    if (seen && !prepared.promptSent) {
      prepared = this.markSent(prepared, fence)
      if (!prepared) return
    }
    if (session && reviewTurnUnsettled(prepared, session)) return
    if (
      seen &&
      this.core.host.completionInput &&
      session?.outcome === "succeeded" &&
      finishedSubmissionInput(session, prepared.promptID) &&
      this.reserveReportReminder(prepared)
    )
      return
    if (seen)
      return this.stop(prepared, "The Auditor's turn ended without a report for this round", fence)
    if (prepared.promptSent)
      return this.stop(
        prepared,
        "The settled Auditor session no longer contains its assigned input",
        fence,
      )
    // Nothing shows this round's prompt: send it. The host admits one prompt ID once.
    const slot = await this.admitSlot(prepared, Boolean(session))
    if (slot) await this.send(prepared, session, slot, fence)
  }

  async checkIdleSubmission(sessionID: string) {
    if (!this.core.host.completionInput) return
    const review = this.reviews.forSession(sessionID)
    if (review?.state !== "running" || !review.promptSent || !this.ownsAuditorTurn(review)) return
    const session = await this.core.host.session(sessionID, { messages: true })
    if (finishedSubmissionInput(session, review.promptID)) return this.reserveReportReminder(review)
  }

  private reserveReportReminder(review: IntegrationReviewRecord) {
    return this.store.atomic(() => {
      if (
        this.store.hasActivity(review.planID, review.taskIDs[0]!, {
          events: ["AUDITOR_REPORT_REMINDER"],
          payload: { reviewID: review.id, round: review.round },
        })
      )
        return false
      const updated = this.revise(review.id, RUNTIME_ACTOR, "report-reminder", (current) =>
        current.version === review.version && current.state === "running"
          ? { state: "running", promptSent: false, promptID: messageID() }
          : undefined,
      )
      if (!updated) return false
      this.store.record(review.planID, review.taskIDs[0]!, "AUDITOR_REPORT_REMINDER", {
        reviewID: review.id,
        round: review.round,
      })
      return true
    })
  }

  private async promptSeen(review: IntegrationReviewRecord, session?: HostSession) {
    const observed =
      session ?? (await this.core.host.session(review.sessionID!, { messages: true }))
    return (
      observed?.turn?.inputID === review.promptID ||
      Boolean(await hostMessageByID(this.core.host, review.sessionID!, review.promptID!))
    )
  }

  private async ensureWorktree(review: IntegrationReviewRecord, fence: number) {
    if (review.workspace && existsSync(review.workspace)) return review
    let effect = this.worktreeEffect(review)
    let workspace = completedWorkspace(effect)
    if (!workspace) {
      if (!effect || !["intended", "uncertain"].includes(effect.state))
        effect = this.deps.effect(
          review.planID,
          review.taskID,
          null,
          WORKTREE_KIND,
          {
            reviewID: review.id,
            round: review.round,
            workspace: canonicalProjectWorktreePath(
              this.core.directory,
              `lazers-integration-review-${review.id}-${review.round}`,
            ),
            base: review.finalCommit ?? review.candidateHead,
          } satisfies WorktreePayload,
          fence,
        )
      const problem = await this.createWorktree(effect, fence)
      if (problem) return this.stop(review, `Review worktree: ${problem}`, fence)
      workspace = completedWorkspace(this.worktreeEffect(review))
      if (!workspace) return undefined
    }
    const created = workspace
    return this.fenced(fence, () =>
      this.revise(review.id, RUNTIME_ACTOR, "worktree-ready", (current) =>
        current.state === "running" && current.round === review.round
          ? { workspace: created }
          : undefined,
      ),
    )
  }

  /**
   * Creation and recovery are the same observed step. A lost response throws after the native
   * worktree exists, so the second observation adopts it; nothing is left uncertain on the plan.
   */
  private async createWorktree(effect: EffectRow, fence: number): Promise<string | undefined> {
    const payload = JSON.parse(effect.payload) as WorktreePayload
    const reconcile = () => this.deps.reconcileWorktreeEffect(effect, payload, fence)
    let problem = `${payload.workspace} exists at another commit; it was preserved`
    try {
      if (await reconcile()) return undefined
    } catch (error) {
      problem = errorText(error)
      if (existsSync(payload.workspace) && (await reconcile().catch(() => false))) return undefined
    }
    this.deps.supersedeEffect(effect, problem, fence)
    return problem
  }

  private worktreeEffect(review: IntegrationReviewRecord) {
    return this.store
      .effects(review.planID)
      .findLast(
        (effect) =>
          effect.kind === WORKTREE_KIND &&
          (JSON.parse(effect.payload) as WorktreePayload).reviewID === review.id,
      )
  }

  private async admitSlot(review: IntegrationReviewRecord, sessionExists: boolean) {
    const { capacity } = this.deps
    const request = await capacity.nativeRequest(review.architectSessionID, slotCall(review))
    const id =
      request && ["queued", "admitted"].includes(request.state)
        ? request.id
        : await capacity.ensureNativeQueued({
            parentSessionID: review.architectSessionID,
            toolCallID: slotCall(review),
            agent: "auditor",
            description: title(review),
            ...(sessionExists ? { existingSessionID: review.sessionID! } : {}),
          })
    return (await capacity.admitNative(id)) ? id : undefined
  }

  private async send(
    review: IntegrationReviewRecord,
    session: HostSession | null,
    slot: string,
    fence: number,
  ) {
    const { host } = this.core
    const id = review.sessionID!
    const directory = review.workspace!
    const model = review.model!
    try {
      if (!host.createIntegrationReview || !host.promptIntegrationReview)
        throw new Error("The native host cannot run a registered Auditor review session")
      if (!this.ownsAuditorTurn(review, true)) return
      if (!session)
        await host.createIntegrationReview({
          id,
          // The review stores its Architect. Native child completion would independently wake it.
          model,
          directory,
          title: taskSessionTitle(this.store, "auditor", review.planID, review.taskIDs),
          reviewID: review.id,
        })
      // A slot lost to a restart is requested again on the next tick.
      if (!(await this.deps.capacity.bindNativeChild(slot, id))) return
      if (!this.ownsAuditorTurn(review, true)) return
      await host.promptIntegrationReview({
        sessionID: id,
        id: review.promptID!,
        reviewID: review.id,
        directory,
        model,
        text: [
          reviewPrompt(review, cancelledSharedSources(this.store, review.planID)),
          taskHandoffBrief(this.store, review.planID, review.taskIDs),
        ].join("\n\n"),
      })
    } catch (error) {
      // A lost response may still have created the session or admitted the prompt: the next tick
      // observes both by their IDs.
      const observed = await host.session(id, { messages: true })
      if (observed && !session) return
      if (
        observed &&
        (reviewTurnUnsettled(review, observed) || (await this.promptSeen(review, observed)))
      )
        return
      await this.stop(review, `Auditor start failed: ${errorText(error)}`, fence)
      return
    }
    this.markSent(review, fence)
  }

  private markSent(review: IntegrationReviewRecord, fence: number) {
    return this.fenced(fence, () =>
      this.revise(review.id, RUNTIME_ACTOR, "prompt-sent", (current) =>
        current.promptID === review.promptID && !current.promptSent
          ? { promptSent: true }
          : undefined,
      ),
    )
  }

  private async stop(review: IntegrationReviewRecord, reason: string, fence: number) {
    this.fenced(fence, () =>
      this.store.atomic(() => {
        const stopped = this.revise(review.id, RUNTIME_ACTOR, "stopped", (current) =>
          current.state === "running" && current.version === review.version
            ? { state: "stopped", detail: reason }
            : undefined,
        )
        if (stopped) this.notify(stopped)
      }),
    )
    await this.releaseSlot(review)
    return undefined
  }

  /** A review that will not run: its plan ended, or a crash left an effect or slot request behind. */
  private async settle(review: IntegrationReviewRecord, fence: number) {
    const effect = this.worktreeEffect(review)
    if (effect && ["intended", "uncertain"].includes(effect.state))
      this.deps.supersedeEffect(effect, `Its review is ${review.state}`, fence)
    const cancelled = this.store.plan(review.planID)?.state === "cancelled"
    if (cancelled && !["superseded", "landed"].includes(review.state))
      this.fenced(fence, () =>
        this.revise(review.id, RUNTIME_ACTOR, "superseded", (current) =>
          ["superseded", "landed"].includes(current.state)
            ? undefined
            : { state: "superseded", detail: "Its plan was cancelled" },
        ),
      )
    await this.settleSession(review)
  }

  /** Best effort: a superseded or rejected session's later report is refused whatever happens here. */
  private async settleSession(review: IntegrationReviewRecord) {
    if (!review.sessionID) return
    const session = await this.core.host.session(review.sessionID).catch(() => undefined)
    if (session?.busy) await this.core.host.interrupt(review.sessionID).catch(() => undefined)
    else await this.releaseSlot(review)
  }

  private async releaseSlot(review: IntegrationReviewRecord) {
    const request = await this.deps.capacity.nativeRequest(
      review.architectSessionID,
      slotCall(review),
    )
    if (request) await this.deps.capacity.releaseNativeRequest(request.id, request.request_key)
  }

  private async auditorRoute() {
    const configured = new ModelMappingStore(this.store.repository).agentRoute("auditor")
    const native = configured?.route ?? (await this.core.host.workerModel?.("auditor"))
    if (!native)
      throw new Error("No configured Auditor route is available; configure one, then retry")
    return ModelPolicy.parse(native)
  }

  private assertAction(review: IntegrationReviewRecord, action: "start" | "resume" | "reject") {
    const actions = integrationReviewActions(review.state)
    if (!actions.includes(action))
      throw new Error(`Review is ${review.state}; available actions: ${actions.join(", ")}`)
  }

  private revise(
    reviewID: string,
    actor: string,
    event: string,
    change: Parameters<typeof reviseReview>[3],
  ) {
    return reviseReview(this.store, reviewID, { actor, event, now: this.core.now() }, change)
  }

  private fenced<T>(fence: number, run: () => T) {
    return this.store.fencedAtomic(this.core.owner, fence, run)
  }

  private notify(review: IntegrationReviewRecord) {
    this.deps.outcome(
      review.planID,
      {
        status: "integration-review",
        reviewID: review.id,
        state: review.state,
        round: review.round,
        taskIDs: review.taskIDs,
        ...(review.taskID ? { taskID: review.taskID } : {}),
        finalCommit: review.finalCommit,
        reason: review.detail,
        problems: review.problems,
        allowedActions: integrationReviewActions(review.state),
      },
      true,
    )
  }
}

/** The created worktree, while it still exists. */
function completedWorkspace(effect: EffectRow | undefined) {
  if (effect?.state !== "completed" || !effect.receipt) return undefined
  const { workspace } = JSON.parse(effect.receipt) as { workspace: string }
  return existsSync(workspace) ? workspace : undefined
}
