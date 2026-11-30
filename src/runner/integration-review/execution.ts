import { randomUUID } from "node:crypto"
import { isAncestorAsync } from "../integration/git.ts"
import { gitAsync } from "../artifacts.ts"
import { ModelMappingStore } from "../../models/mapping-store.ts"
import { ModelPolicy } from "../schema.ts"
import type { HostSession, RunnerHostMessage } from "../host.ts"
import { CodeReviewIntegrationTargetStore } from "../../code-review/integrations/target-store.ts"
import {
  IntegrationReviewInput,
  type IntegrationReviewRecord,
  type IntegrationReviewReport,
} from "./contract.ts"
import { IntegrationReviewStore } from "./store.ts"
import type { IntegrationReviewContext } from "./context.ts"
import { stageIntegrationReview } from "./stage.ts"
import { ensureIntegrationReviewWorktree } from "./worktree.ts"
import { extractIntegrationReviewReport, validateIntegrationReviewReport } from "./report.ts"
import { resolveLocalTargetHead } from "../integration/target-ref.ts"

function actionsFor(record: IntegrationReviewRecord) {
  switch (record.state) {
    case "staged":
      return ["start", "inspect", "reject"]
    case "queued":
    case "starting":
    case "reviewing":
      return ["inspect", "resume", "reject"]
    case "uncertain":
    case "interrupted":
      return ["inspect", "resume", "reject"]
    case "report-ready":
      return ["inspect", "finalize", "reconcile", "reject", "resume"]
    case "repair-needed":
      return ["inspect", "resume", "reject"]
    case "rejected":
    case "failed":
      return ["inspect", "resume", "stage"]
    case "accepted":
      return ["inspect", "reconcile"]
    case "landed":
      return ["inspect"]
  }
}

function modelEqual(left: ModelPolicy | null | undefined, right: ModelPolicy | null | undefined) {
  return (
    left?.providerID === right?.providerID &&
    left?.id === right?.id &&
    left?.variant === right?.variant
  )
}

function reviewPrompt(record: IntegrationReviewRecord, prior: IntegrationReviewReport | null) {
  const expected = {
    schema: "lazers-integration-review-report/v1",
    reviewID: record.id,
    candidate: {
      head: record.reviewedHead,
      stagedHead: record.candidateHead,
      targetBaselineHead: record.targetBaselineHead,
      artifact: record.artifact,
      targetID: record.targetID,
      targetBranch: record.targetBranch,
      taskIDs: record.taskIDs,
      participants: record.participants.map(({ taskID, attemptID, artifact, baseCommit }) => ({
        taskID,
        attemptID,
        artifact,
        baseCommit,
      })),
    },
    findings: [],
    fixes: [],
    coverage: { selected: [], omitted: [], uncertain: [] },
    checks: [],
    finalCommit: record.reviewedHead,
    concerns: [],
  }
  return [
    `Conduct a fresh adversarial review of the exact staged integration candidate.`,
    `Review ID: ${record.id}`,
    `Plan: ${record.planID}; scope: ${record.scope}; participants: ${record.taskIDs.join(", ")}`,
    `Target identity: ${record.targetID ?? "legacy branch"} ${record.targetBranch}`,
    `Original accepted artifact: ${record.artifact}`,
    `Candidate HEAD at this review round: ${record.reviewedHead}`,
    `Review worktree: ${record.workspace}`,
    `Architect's staging reason: ${record.reason ?? "not recorded"}`,
    `Declared participating behavior and combined checks:\n${JSON.stringify(record.checks, null, 2)}`,
    prior
      ? `Prior report (retain its findings and fixes; address unresolved items, then re-run affected checks):\n${JSON.stringify(prior, null, 2)}`
      : "This is the initial review. Do not assume earlier review or verification.",
    "Inspect the code and its behavior, not just the prior report. Use the registered Auditor role's normal project tools and permissions. Keep work in this retained review worktree.",
    "If fixes are needed, append commits; do not rewrite, amend, rebase or replace the original artifact/attempt history. Report every fixed or still-open finding and the appended commit IDs that address fixes. Never claim a command passed unless you ran that exact command and observed its exit status.",
    "Select at least one declared task behavior check for each participant with checks, and at least one combined check when any are declared. Mark every other declared check omitted with a concrete reason, or uncertain. Report the exact command, exit code, outcome and concise observed evidence for each selected check.",
    "Return one complete JSON object only. Findings and concerns may be empty. A report with open findings, failed checks or uncertain coverage is returned to the Architect for repair; do not declare it accepted.",
    `Required report shape:\n${JSON.stringify(expected, null, 2)}`,
  ].join("\n\n")
}

function sessionMatches(
  context: IntegrationReviewContext,
  record: IntegrationReviewRecord,
  session: HostSession,
) {
  return (
    session.id === record.sessionID &&
    session.projectID === context.projectID &&
    session.agent === "auditor" &&
    session.metadata?.lazersIntegrationReviewID === record.id &&
    Boolean(record.workspace) &&
    session.directory === record.workspace &&
    modelEqual(session.model, record.model)
  )
}

function assistantText(messages: RunnerHostMessage[]) {
  return messages
    .filter((message) => message.type === "assistant")
    .map((message) => message.text)
    .filter(Boolean)
    .at(-1)
}

function setReview(
  context: IntegrationReviewContext,
  record: IntegrationReviewRecord,
  actor: string,
  requestID: string,
  event: string,
  patch: Partial<
    Pick<
      IntegrationReviewRecord,
      | "state"
      | "reviewedHead"
      | "finalCommit"
      | "acceptedTargetHead"
      | "workspace"
      | "report"
      | "sessionID"
      | "promptID"
      | "promptState"
      | "model"
      | "round"
      | "reason"
      | "reconciliationReason"
    >
  >,
  payload: unknown,
) {
  return new IntegrationReviewStore(context.store.repository).update(
    record.id,
    actor,
    event,
    patch,
    payload,
    context.now(),
    requestID,
  )
}

function currentReview(context: IntegrationReviewContext, reviewID: string) {
  const record = new IntegrationReviewStore(context.store.repository).get(reviewID)
  if (!record) throw new Error("Integration review not found")
  return record
}

function reportFailureReason(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

export class IntegrationReviewExecution {
  constructor(private readonly context: IntegrationReviewContext) {}

  async execute(raw: unknown, caller: string) {
    const input = IntegrationReviewInput.parse(raw)
    const owner = await this.context.host.session(caller)
    if (!this.context.validArchitect(owner))
      throw new Error("A live same-project Architect session must control integration review")
    if (input.action === "stage") return stageIntegrationReview(this.context, input, caller)

    const reviews = new IntegrationReviewStore(this.context.store.repository)
    let record = reviews.get(input.reviewID)
    if (!record) throw new Error("Integration review not found")
    if (reviews.hasRequest(record.id, input.requestID))
      return this.response(currentReview(this.context, record.id))

    switch (input.action) {
      case "inspect":
        return this.inspect(record)
      case "start":
        if (record.state !== "staged")
          throw new Error(`Review is ${record.state}; use one of its advertised actions`)
        record = await ensureIntegrationReviewWorktree(
          this.context,
          record,
          caller,
          input.requestID,
        )
        return this.runRound(record, caller, input.requestID)
      case "resume":
        return this.resume(record, caller, input.requestID, input.reason)
      case "reject":
        return this.reject(record, caller, input.requestID, input.reason)
      case "reconcile":
        return this.reconcile(
          record,
          caller,
          input.requestID,
          input.expectedTargetHead,
          input.reason,
        )
      case "finalize":
        return this.finalize(
          record,
          caller,
          input.requestID,
          input.expectedTargetHead,
          input.reason,
        )
    }
  }

  private response(record: IntegrationReviewRecord) {
    return { status: `review-${record.state}`, review: record, actions: actionsFor(record) }
  }

  private inspect(record: IntegrationReviewRecord) {
    return {
      ...this.response(record),
      history: new IntegrationReviewStore(this.context.store.repository).history(record.id),
    }
  }

  private async latestAuditorModel(): Promise<ModelPolicy> {
    const configured = new ModelMappingStore(this.context.store.repository).agentRoute("auditor")
    const native = configured?.route ?? (await this.context.host.workerModel?.("auditor"))
    if (!native)
      throw new Error("No configured Auditor route is available; configure one, then resume")
    return ModelPolicy.parse(native)
  }

  private async readSession(record: IntegrationReviewRecord) {
    if (!record.sessionID) return undefined
    const session = await this.context.host.session(record.sessionID, { messages: true })
    if (!session) return null
    if (!sessionMatches(this.context, record, session))
      throw new Error("Recorded Auditor session identity, worktree or pinned route changed")
    return session
  }

  private async resume(
    record: IntegrationReviewRecord,
    actor: string,
    requestID: string,
    reason: string,
  ) {
    if (record.state === "report-ready" || record.state === "accepted" || record.state === "landed")
      return this.response(record)
    if (record.state === "reconciling")
      throw new Error("Review target reconciliation is already in progress; inspect the review")
    if (record.state === "staged") throw new Error("Start a staged review with action=start")

    if (record.sessionID) {
      const session = await this.readSession(record)
      if (
        session &&
        (session.busy || session.pendingInput || session.pendingPermissions || session.pendingForms)
      )
        return { ...this.response(record), status: "review-running" }
      if (
        session &&
        session.turn?.inputID === record.promptID &&
        session.turn.state === "completed" &&
        session.outcome === "succeeded" &&
        ["starting", "reviewing", "uncertain", "interrupted"].includes(record.state)
      )
        return this.collectReport(record, actor, requestID, session)
    }
    const withWorkspace = await ensureIntegrationReviewWorktree(
      this.context,
      record,
      actor,
      requestID,
    )
    return this.runRound(withWorkspace, actor, requestID, reason)
  }

  private async ensureCapacity(
    actor: string,
    reviewID: string,
    round: number,
    existingSessionID?: string,
  ) {
    if (existingSessionID) {
      const current = await this.context.capacity.nativeExecution(existingSessionID)
      if (current) return { requestID: current.id, requestKey: current.key }
    }
    const requestID = await this.context.capacity.ensureNativeQueued({
      parentSessionID: actor,
      toolCallID: `lazers-integration-review:${reviewID}:${round}`,
      agent: "auditor",
      description: `Integration review ${reviewID}`,
      ...(existingSessionID ? { existingSessionID } : {}),
    })
    await this.context.capacity.waitForNative(requestID, new AbortController().signal)
    return {
      requestID,
      requestKey: `native:${actor}:lazers-integration-review:${reviewID}:${round}`,
    }
  }

  private async releaseCapacity(sessionID: string | undefined, admissionID: string | undefined) {
    if (!admissionID) return
    const execution = sessionID ? await this.context.capacity.nativeExecution(sessionID) : undefined
    if (execution) await this.context.capacity.releaseNativeRequest(execution.id, execution.key)
    else await this.context.capacity.releaseNativeRequest(admissionID)
  }

  private queueRound(
    record: IntegrationReviewRecord,
    actor: string,
    requestID: string,
    reason: string | undefined,
    round: number,
  ) {
    if (record.state === "queued") return record
    return setReview(
      this.context,
      record,
      actor,
      requestID,
      "review-queued",
      { state: "queued" },
      { reason: reason ?? null, round },
    )
  }

  private async admitRound(
    record: IntegrationReviewRecord,
    actor: string,
    requestID: string,
    round: number,
    existingSessionID: string | undefined,
  ) {
    try {
      return await this.ensureCapacity(actor, record.id, round, existingSessionID)
    } catch (error) {
      const current = currentReview(this.context, record.id)
      if (current.state === "queued")
        setReview(
          this.context,
          current,
          actor,
          requestID,
          "capacity-failed",
          {
            state: "failed",
            reason: `Auditor capacity admission failed: ${reportFailureReason(error)}`,
          },
          { reason: reportFailureReason(error), round },
        )
      throw error
    }
  }

  private async routeForRound(
    record: IntegrationReviewRecord,
    actor: string,
    requestID: string,
    round: number,
    existingSessionID: string | undefined,
    admissionID: string,
  ) {
    try {
      return existingSessionID ? ModelPolicy.parse(record.model) : await this.latestAuditorModel()
    } catch (error) {
      await this.releaseCapacity(existingSessionID, admissionID).catch(() => undefined)
      const current = currentReview(this.context, record.id)
      if (current.state === "queued")
        setReview(
          this.context,
          current,
          actor,
          requestID,
          "route-unavailable",
          { state: "failed", reason: reportFailureReason(error) },
          { reason: reportFailureReason(error), round },
        )
      throw error
    }
  }

  private async allocateRound(
    record: IntegrationReviewRecord,
    actor: string,
    requestID: string,
    round: number,
    reason: string | undefined,
    model: ModelPolicy,
    existingSessionID: string | undefined,
  ) {
    const base = await gitAsync(record.workspace!, ["rev-parse", "--verify", "HEAD"])
    record = setReview(
      this.context,
      record,
      actor,
      requestID,
      "candidate-refreshed",
      { reviewedHead: base },
      { reviewedHead: base, reason: reason ?? null },
    )
    const sessionID = existingSessionID ?? randomUUID()
    const promptID = randomUUID()
    const allocated = new IntegrationReviewStore(this.context.store.repository).allocateSession({
      reviewID: record.id,
      requestID,
      actor,
      sessionID,
      promptID,
      model,
      round,
      now: this.context.now(),
    })
    return { ...allocated, sessionID, promptID }
  }

  private async createAndPromptRound(
    record: IntegrationReviewRecord,
    actor: string,
    requestID: string,
    admission: { requestID: string },
    sessionID: string,
    promptID: string,
    model: ModelPolicy,
    createSession: boolean,
    round: number,
  ) {
    try {
      if (createSession) {
        if (!this.context.host.createIntegrationReview)
          throw new Error("Native host does not expose registered Auditor session creation")
        await this.context.host.createIntegrationReview({
          id: sessionID,
          parentID: actor,
          model,
          directory: record.workspace!,
          title: `LAZERS Auditor integration review ${record.id}`,
          reviewID: record.id,
        })
      }
      if (!(await this.context.capacity.bindNativeChild(admission.requestID, sessionID)))
        throw new Error("Auditor capacity admission was not bound to its exact native session")
      const observed = await this.context.host.session(sessionID, { messages: true })
      if (!observed || !sessionMatches(this.context, record, observed))
        throw new Error(
          "Created native session does not match the registered Auditor review identity",
        )
      if (
        !new IntegrationReviewStore(this.context.store.repository).claimPrompt(
          record.id,
          requestID,
          actor,
          this.context.now(),
        )
      )
        throw new Error(
          "Review prompt is already intended or the review moved; inspect before retrying",
        )
      const prompt = reviewPrompt(record, record.report)
      if (!this.context.host.promptIntegrationReview)
        throw new Error("Native host does not expose exact registered Auditor review prompting")
      await this.context.host.promptIntegrationReview({
        sessionID,
        id: promptID,
        reviewID: record.id,
        directory: record.workspace!,
        model,
        text: prompt,
      })
      return setReview(
        this.context,
        record,
        actor,
        requestID,
        "review-prompt-sent",
        { state: "reviewing", promptState: "sent" },
        { sessionID, promptID, model, round },
      )
    } catch (error) {
      await this.recordUncertainStart(
        record,
        actor,
        requestID,
        sessionID,
        promptID,
        admission,
        error,
      )
      throw new Error(
        `Auditor start or prompt is uncertain; inspect and explicitly resume the retained review: ${reportFailureReason(error)}`,
        { cause: error },
      )
    }
  }

  private async recordUncertainStart(
    record: IntegrationReviewRecord,
    actor: string,
    requestID: string,
    sessionID: string,
    promptID: string,
    admission: { requestID: string },
    error: unknown,
  ) {
    const current = currentReview(this.context, record.id)
    if (["starting", "reviewing"].includes(current.state))
      setReview(
        this.context,
        current,
        actor,
        requestID,
        "review-start-uncertain",
        {
          state: "uncertain",
          promptState: current.promptState === "intended" ? "uncertain" : current.promptState,
          reason: reportFailureReason(error),
        },
        { reason: reportFailureReason(error), sessionID, promptID },
      )
    const session = await this.context.host.session(sessionID).catch(() => undefined)
    if (!session || (!session.busy && !session.pendingInput))
      await this.releaseCapacity(sessionID, admission.requestID).catch(() => undefined)
  }

  private async finishRound(
    record: IntegrationReviewRecord,
    actor: string,
    requestID: string,
    sessionID: string,
    promptID: string,
    admissionID: string,
  ) {
    if (!this.context.host.waitForSession)
      return { ...this.response(record), status: "review-started" }
    try {
      await this.context.host.waitForSession(sessionID)
    } catch (error) {
      const current = currentReview(this.context, record.id)
      if (current.state === "reviewing")
        record = setReview(
          this.context,
          current,
          actor,
          requestID,
          "review-interrupted",
          { state: "interrupted", reason: reportFailureReason(error) },
          { sessionID, promptID, reason: reportFailureReason(error) },
        )
      const observed = await this.context.host.session(sessionID).catch(() => undefined)
      if (!observed || (!observed.busy && !observed.pendingInput))
        await this.releaseCapacity(sessionID, admissionID).catch(() => undefined)
      return {
        ...this.response(record),
        status: "review-interrupted",
        recovery: "resume the exact session or seed a replacement from the retained report",
      }
    }

    const completed = await this.context.host.session(sessionID, { messages: true })
    await this.releaseCapacity(sessionID, admissionID).catch(() => undefined)
    if (!completed)
      return this.interrupt(record, actor, requestID, "Auditor session disappeared after its turn")
    if (!sessionMatches(this.context, record, completed))
      return this.interrupt(
        record,
        actor,
        requestID,
        "Auditor session identity changed after its turn",
      )
    return this.collectReport(record, actor, requestID, completed)
  }

  private async runRound(
    record: IntegrationReviewRecord,
    actor: string,
    requestID: string,
    reason?: string,
  ) {
    if (!record.workspace) throw new Error("Auditor review worktree is unavailable")
    const existingSession = record.sessionID ? await this.readSession(record) : undefined
    const usableSession =
      existingSession && existingSession !== null && !existingSession.archived
        ? existingSession
        : undefined
    const round = record.round + 1
    record = this.queueRound(record, actor, requestID, reason, round)
    const admission = await this.admitRound(record, actor, requestID, round, usableSession?.id)
    const model = await this.routeForRound(
      record,
      actor,
      requestID,
      round,
      usableSession?.id,
      admission.requestID,
    )
    const allocated = await this.allocateRound(
      record,
      actor,
      requestID,
      round,
      reason,
      model,
      usableSession?.id,
    )
    if (!allocated.allocated)
      return { ...this.response(allocated.record), status: "review-running" }
    const started = await this.createAndPromptRound(
      allocated.record,
      actor,
      requestID,
      admission,
      allocated.sessionID,
      allocated.promptID,
      model,
      !usableSession,
      round,
    )
    return this.finishRound(
      started,
      actor,
      requestID,
      allocated.sessionID,
      allocated.promptID,
      admission.requestID,
    )
  }

  private async collectReport(
    record: IntegrationReviewRecord,
    actor: string,
    requestID: string,
    session: HostSession,
  ) {
    if (!sessionMatches(this.context, record, session))
      return this.interrupt(record, actor, requestID, "Auditor session identity changed")
    if (
      !record.promptID ||
      session.turn?.inputID !== record.promptID ||
      session.turn.state !== "completed" ||
      session.outcome !== "succeeded"
    )
      return this.interrupt(
        record,
        actor,
        requestID,
        "Auditor turn is idle, interrupted or incomplete; no report can complete this review",
      )
    if (record.state === "starting" || record.state === "uncertain")
      record = setReview(
        this.context,
        record,
        actor,
        requestID,
        "review-turn-reconciled",
        { state: "reviewing", promptState: "sent" },
        { sessionID: session.id, promptID: record.promptID, turn: session.turn },
      )
    const text = assistantText(session.messages)
    if (!text)
      return this.interrupt(
        record,
        actor,
        requestID,
        "Completed Auditor turn contained no final report",
      )
    let report: IntegrationReviewReport
    try {
      report = extractIntegrationReviewReport(text)
    } catch (error) {
      const next = setReview(
        this.context,
        record,
        actor,
        requestID,
        "report-invalid",
        { state: "repair-needed", reason: reportFailureReason(error) },
        { sessionID: session.id, promptID: record.promptID, error: reportFailureReason(error) },
      )
      return this.response(next)
    }

    try {
      const validation = await validateIntegrationReviewReport(record, report)
      const next = setReview(
        this.context,
        record,
        actor,
        requestID,
        validation.complete ? "report-ready" : "repair-needed",
        {
          state: validation.state,
          report: validation.report,
          finalCommit: validation.report.finalCommit,
          reason: validation.reason,
          promptState: "sent",
        },
        { sessionID: session.id, promptID: record.promptID, report: validation.report },
      )
      return this.response(next)
    } catch (error) {
      const next = setReview(
        this.context,
        record,
        actor,
        requestID,
        "report-needs-repair",
        { state: "repair-needed", report, reason: reportFailureReason(error) },
        {
          sessionID: session.id,
          promptID: record.promptID,
          report,
          error: reportFailureReason(error),
        },
      )
      return this.response(next)
    }
  }

  private interrupt(
    record: IntegrationReviewRecord,
    actor: string,
    requestID: string,
    reason: string,
  ) {
    if (record.state === "interrupted") return Promise.resolve(this.response(record))
    const next = setReview(
      this.context,
      record,
      actor,
      requestID,
      "review-interrupted",
      { state: "interrupted", reason },
      { sessionID: record.sessionID, promptID: record.promptID, reason },
    )
    return Promise.resolve(this.response(next))
  }

  private async reject(
    record: IntegrationReviewRecord,
    actor: string,
    requestID: string,
    reason: string,
  ) {
    if (record.state === "landed") throw new Error("An integrated review is immutable")
    const next = setReview(
      this.context,
      record,
      actor,
      requestID,
      "architect-rejected",
      { state: "rejected", reason, acceptedTargetHead: null },
      { reason, sessionID: record.sessionID, report: record.report },
    )
    return this.response(next)
  }

  private async verifyTarget(record: IntegrationReviewRecord, expectedTargetHead: string) {
    const directory = this.context.store.planGitDirectory(record.planID)
    const current = await resolveLocalTargetHead(directory, record.targetBranch)
    if (current !== expectedTargetHead)
      throw new Error("Target head changed; inspect it and explicitly reconcile or re-stage")
    const stored = new CodeReviewIntegrationTargetStore(
      this.context.store.repository,
    ).targetByBranch(record.targetBranch)
    const targetID = stored?.target.id ?? null
    if (targetID !== record.targetID)
      throw new Error("Target identity changed; stage a new review for the new target")
    if (!(await isAncestorAsync(directory, record.candidateHead, current)))
      throw new Error(
        "Target no longer contains the Architect-staged candidate range; stage a new review",
      )
    return { directory, head: current }
  }

  private async finalize(
    record: IntegrationReviewRecord,
    actor: string,
    requestID: string,
    expectedTargetHead: string,
    reason: string,
  ) {
    if (record.state !== "report-ready" || !record.report || !record.finalCommit)
      throw new Error("Only a complete, clean Auditor report can receive Architect final judgment")
    const validation = await validateIntegrationReviewReport(record, record.report)
    if (!validation.complete)
      throw new Error(validation.reason ?? "Auditor report is no longer complete")
    const { directory, head } = await this.verifyTarget(record, expectedTargetHead)
    if (!(await isAncestorAsync(directory, record.finalCommit, head)))
      throw new Error("The Auditor's final commit is not landed on the selected target branch")
    const next = setReview(
      this.context,
      record,
      actor,
      requestID,
      "architect-accepted",
      { state: "accepted", acceptedTargetHead: head, reason },
      { reason, expectedTargetHead: head, finalCommit: record.finalCommit },
    )
    return this.response(next)
  }

  private async reconcile(
    record: IntegrationReviewRecord,
    actor: string,
    requestID: string,
    expectedTargetHead: string,
    reason: string,
  ) {
    if (
      !["report-ready", "accepted"].includes(record.state) ||
      !record.report ||
      !record.finalCommit
    )
      throw new Error(
        "Only a complete reviewed candidate can be reconciled against target movement",
      )
    const validation = await validateIntegrationReviewReport(record, record.report)
    if (!validation.complete)
      throw new Error(validation.reason ?? "Auditor report is no longer complete")
    const { directory, head } = await this.verifyTarget(record, expectedTargetHead)
    if (!(await isAncestorAsync(directory, record.finalCommit, head)))
      throw new Error(
        "Target movement rewrote or removed the reviewed final commit; stage a new review",
      )
    let next = setReview(
      this.context,
      record,
      actor,
      requestID,
      "target-reconciliation-started",
      { state: "reconciling", reconciliationReason: reason },
      { reason, previousAcceptedHead: record.acceptedTargetHead, expectedTargetHead: head },
    )
    next = setReview(
      this.context,
      next,
      actor,
      requestID,
      "target-reconciled",
      { state: "accepted", acceptedTargetHead: head, reconciliationReason: reason },
      { reason, acceptedTargetHead: head, finalCommit: record.finalCommit },
    )
    return this.response(next)
  }
}
