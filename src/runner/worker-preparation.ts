import { currentAgentID } from "../agents/names.ts"
import { taskHandoffBrief } from "./task-handoff-brief.ts"
import { completionRow, missingResultReason } from "./task-completion.ts"
import { attemptPhase } from "./task-phase.ts"
import { prepareColdDispatch } from "./cold-dispatch.ts"
import { sameNativeModel } from "./model-route.ts"
import { workerAgent, workerTaskAssignment } from "./worker-agent.ts"
import {
  prepareScopeInstruction,
  scopeInstructionConfirmed,
} from "./scope-narrowing/preparation.ts"
import { attemptModel } from "./attempt-model.ts"
import { effectSuperseded, errorText } from "./runtime-helpers.ts"
import { WorkerPersona } from "./schema.ts"
import { selfEvaluationPrompt } from "./completion-packet.ts"
import type { PlanRow, AttemptRow } from "./store.ts"
import { workerPersonaLabels, workerPersonaOverlay } from "../personas/index.ts"
import type { ArchitectOwnership } from "./architect-ownership.ts"
import type { Dispatch } from "./dispatch.ts"
import type { RetainedRepairRecords } from "./retained-repair-records.ts"
import type { RuntimeJournal } from "./runtime-journal.ts"
import type { StartupSettlement } from "./startup-settlement.ts"
import type { VerificationReview } from "./verification-review.ts"
import type { WorkerObservation } from "./worker-observation.ts"
import type { RuntimeCore } from "./runtime-core.ts"
import type { WorkerPlacementObservation } from "./host.ts"

const placementEvent = "WORKER_PLACEMENT_OBSERVED"

/** What `WorkerPreparation` reads from the coordinator and its sibling modules; calls are lazy arrows. */
export type WorkerPreparationDeps = {
  wakeScheduler?: (delayMs: number) => void
  effect: RuntimeJournal["effect"]
  supersedeEffect: RuntimeJournal["supersedeEffect"]
  hold: RuntimeJournal["hold"]
  receipt: RuntimeJournal["receipt"]
  uncertain: RuntimeJournal["uncertain"]
  promptAdmissionAllowed: Dispatch["promptAdmissionAllowed"]
  repairFailureBrief: VerificationReview["repairFailureBrief"]
  repairWarningBrief: VerificationReview["repairWarningBrief"]
  startAuditorReport: VerificationReview["startAuditorReport"]
  retainedRepairForAttempt: RetainedRepairRecords["retainedRepairForAttempt"]
  retainedRepairPromptCurrent: RetainedRepairRecords["retainedRepairPromptCurrent"]
  sessionTitle: ArchitectOwnership["sessionTitle"]
  startupWorkspaceReady: StartupSettlement["startupWorkspaceReady"]
  workerEvent: WorkerObservation["workerEvent"]
  parseTransitionPayload: RetainedRepairRecords["parseTransitionPayload"]
}

/**
 * Worker preparation: adopting a running worker session and preparing the worker for an attempt
 * (session, workspace, prompt). Moved out of `TaskRuntime` without rewriting; the private aliases below
 * keep the member bodies identical to what they were.
 */
export class WorkerPreparation {
  private readonly wakeScheduler: WorkerPreparationDeps["wakeScheduler"]
  private readonly effect: WorkerPreparationDeps["effect"]
  private readonly supersedeEffect: WorkerPreparationDeps["supersedeEffect"]
  private readonly hold: WorkerPreparationDeps["hold"]
  private readonly receipt: WorkerPreparationDeps["receipt"]
  private readonly uncertain: WorkerPreparationDeps["uncertain"]
  private readonly promptAdmissionAllowed: WorkerPreparationDeps["promptAdmissionAllowed"]
  private readonly repairFailureBrief: WorkerPreparationDeps["repairFailureBrief"]
  private readonly repairWarningBrief: WorkerPreparationDeps["repairWarningBrief"]
  private readonly startAuditorReport: WorkerPreparationDeps["startAuditorReport"]
  private readonly retainedRepairForAttempt: WorkerPreparationDeps["retainedRepairForAttempt"]
  private readonly retainedRepairPromptCurrent: WorkerPreparationDeps["retainedRepairPromptCurrent"]
  private readonly sessionTitle: WorkerPreparationDeps["sessionTitle"]
  private readonly startupWorkspaceReady: WorkerPreparationDeps["startupWorkspaceReady"]
  private readonly workerEvent: WorkerPreparationDeps["workerEvent"]
  private readonly parseTransitionPayload: WorkerPreparationDeps["parseTransitionPayload"]

  constructor(
    private readonly core: RuntimeCore,
    deps: WorkerPreparationDeps,
  ) {
    this.wakeScheduler = deps.wakeScheduler
    this.effect = (...args) => deps.effect(...args)
    this.supersedeEffect = (...args) => deps.supersedeEffect(...args)
    this.hold = (...args) => deps.hold(...args)
    this.receipt = (...args) => deps.receipt(...args)
    this.uncertain = (...args) => deps.uncertain(...args)
    this.promptAdmissionAllowed = (...args) => deps.promptAdmissionAllowed(...args)
    this.repairFailureBrief = (...args) => deps.repairFailureBrief(...args)
    this.repairWarningBrief = (...args) => deps.repairWarningBrief(...args)
    this.startAuditorReport = (...args) => deps.startAuditorReport(...args)
    this.retainedRepairForAttempt = (...args) => deps.retainedRepairForAttempt(...args)
    this.retainedRepairPromptCurrent = (...args) => deps.retainedRepairPromptCurrent(...args)
    this.sessionTitle = (...args) => deps.sessionTitle(...args)
    this.startupWorkspaceReady = (...args) => deps.startupWorkspaceReady(...args)
    this.workerEvent = (...args) => deps.workerEvent(...args)
    this.parseTransitionPayload = deps.parseTransitionPayload
  }

  private get store() {
    return this.core.store
  }

  private get owner() {
    return this.core.owner
  }

  private get host() {
    return this.core.host
  }

  /**
   * A resume reserves a fresh input, but the interruption it answers may have been a stale
   * observation: the worker is still inside its previous turn. Prompting it again would queue a
   * second input behind a live turn and the retained-repair fence rightly refuses a busy worker,
   * leaving the attempt in `preparing` while the worker works. When the session is busy on exactly
   * the input the attempt had before the resume, the attempt takes that input back and runs.
   */
  async adoptRunningWorker(plan: PlanRow, attempt: AttemptRow, fence: number) {
    const latest = this.store.activityEvents(plan.id, attempt.task_id, {
      events: ["ATTEMPT_RESUMED"],
      payload: { attemptID: attempt.id },
      newest: true,
      limit: 1,
    })[0]
    const resumed = latest
      ? this.parseTransitionPayload<{
          attemptID?: unknown
          messageID?: unknown
          previousMessageID?: unknown
        }>(latest)
      : undefined
    const previousMessageID = resumed?.previousMessageID
    if (resumed?.messageID !== attempt.message_id || typeof previousMessageID !== "string")
      return false
    const observed = await this.host.session(attempt.session_id, { messages: true })
    if (
      !observed ||
      observed.archived ||
      !observed.busy ||
      observed.directory !== attempt.workspace ||
      observed.turn?.state !== "pending" ||
      observed.turn.inputID !== previousMessageID ||
      observed.messages.some((message) => message.id === attempt.message_id)
    )
      return false
    const adopted = this.store.fenced(this.owner, fence, (db) => {
      if (this.store.plan(plan.id)?.state !== "running") return false
      const changed =
        db
          .query(
            "UPDATE runner_attempts SET state=lz_runner_transition('attempt',state,'running'),message_id=? WHERE id=? AND state='preparing' AND message_id=?",
          )
          .run(previousMessageID, attempt.id, attempt.message_id).changes === 1
      if (changed)
        this.store.record(plan.id, attempt.task_id, "WORKER_RESUME_ADOPTED", {
          attemptID: attempt.id,
          sessionID: attempt.session_id,
          inputID: previousMessageID,
          reservedMessageID: attempt.message_id,
        })
      return changed
    })
    return adopted
  }
  private placementCurrent(plan: PlanRow, attempt: AttemptRow) {
    const current = this.store.currentTaskAttempt(plan.id, attempt.task_id)
    return (
      this.store.plan(plan.id)?.state === "running" &&
      current?.id === attempt.id &&
      attemptPhase(this.store, current) === "assigned" &&
      current.state === "preparing" &&
      current.session_id === attempt.session_id &&
      current.workspace === attempt.workspace &&
      current.message_id === attempt.message_id &&
      current.policy === attempt.policy
    )
  }

  private placementJournal(plan: PlanRow, attempt: AttemptRow, fence: number) {
    const identity = {
      attemptID: attempt.id,
      sessionID: attempt.session_id,
      directory: attempt.workspace,
    }
    const latest = () => {
      const previous = this.store.latestTransition<WorkerPlacementObservation & typeof identity>(
        plan.id,
        attempt.task_id,
        placementEvent,
      )
      return previous?.attemptID === identity.attemptID &&
        previous.sessionID === identity.sessionID &&
        previous.directory === identity.directory
        ? previous
        : undefined
    }
    const persist = (observation: WorkerPlacementObservation, claim: boolean) => {
      return this.store.fencedAtomic(this.owner, fence, () => {
        if (!this.placementCurrent(plan, attempt)) return false
        const current = latest()
        if (claim && current) return false
        const moveID = current?.moveID ?? observation.moveID
        if (observation.moveID && observation.moveID !== moveID) return false
        this.store.recordOnce(plan.id, attempt.task_id, placementEvent, {
          ...identity,
          ...observation,
          ...(moveID ? { moveID } : {}),
        })
        return true
      })
    }
    return {
      previous: latest(),
      claim: () => persist({}, true),
      record: (observation: WorkerPlacementObservation) => persist(observation, false),
    }
  }

  private async prepareNativeWorkerAgent(
    plan: PlanRow,
    attempt: AttemptRow,
    retained: boolean,
    fence: number,
  ) {
    try {
      const placement = await this.host.prepareWorkerAgent?.({
        sessionID: attempt.session_id,
        directory: attempt.workspace,
        attemptID: attempt.id,
        model: attemptModel(this.store, attempt),
        moveIfNeeded: !retained,
        placement: this.placementJournal(plan, attempt, fence),
      })
      return placement !== "pending"
    } catch (error) {
      this.store.fencedAtomic(this.owner, fence, () => {
        if (this.placementCurrent(plan, attempt)) this.hold(plan, errorText(error))
      })
      return false
    }
  }

  private async prepareSkills(attempt: AttemptRow) {
    if (
      !this.core.skillGuidance ||
      currentAgentID(workerAgent(JSON.parse(attempt.policy).agent)) !== "implementor"
    )
      return
    const scope = this.store.effectiveScope(attempt.task_id)
    const text = await this.core.skillGuidance(attempt, scope).catch(() => "")
    if (text)
      return () =>
        JSON.stringify(scope) === JSON.stringify(this.store.effectiveScope(attempt.task_id))
          ? text
          : ""
  }

  private async repairGambits(
    attempt: AttemptRow,
    retainedRepair: ReturnType<RetainedRepairRecords["retainedRepairForAttempt"]>,
    failureBrief: string,
    evidence: NonNullable<Parameters<VerificationReview["repairFailureBrief"]>[1]>,
  ) {
    if (!retainedRepair && !failureBrief) return
    try {
      return await this.core.gambitRepairGuidance?.(
        attempt,
        retainedRepair?.defect ?? failureBrief,
        evidence,
      )
    } catch {
      // Advisory lookup cannot replace the original repair.
    }
  }

  private async retainedPromptAllowed(
    plan: PlanRow,
    attempt: AttemptRow,
    repair: ReturnType<RetainedRepairRecords["retainedRepairForAttempt"]>,
  ) {
    if (!repair) return true
    const current = await this.retainedRepairPromptCurrent(plan, attempt, repair)
    if (current === "changed")
      this.hold(plan, "Retained worker ownership or input changed before repair prompt admission")
    // Another writer's reservation can defer admission until the next tick.
    return current === "current"
  }

  private async preparePromptScope(
    plan: PlanRow,
    attempt: AttemptRow,
    repair: ReturnType<RetainedRepairRecords["retainedRepairForAttempt"]>,
    fence: number,
  ) {
    if (!(await this.retainedPromptAllowed(plan, attempt, repair))) return false
    // Native children inherit their parent's location. Place the owned session before writing
    // the first scope entry; delivery refuses to mutate a session in a different checkout.
    if (!(await this.prepareNativeWorkerAgent(plan, attempt, Boolean(repair), fence))) return false
    if (!(await this.promptAdmissionAllowed(plan.id, attempt))) return false
    await prepareScopeInstruction(this.core, attempt, fence, {
      effect: this.effect,
      receipt: this.receipt,
      uncertain: this.uncertain,
    })
    if (!(await this.promptAdmissionAllowed(plan.id, attempt))) return false
    return this.retainedPromptAllowed(plan, attempt, repair)
  }

  async prepareWorker(plan: PlanRow, attempt: AttemptRow, fence: number) {
    const admissionPlan = this.store.plan(plan.id)
    if (
      !admissionPlan ||
      admissionPlan.state !== "running" ||
      attemptPhase(this.store, attempt) !== "assigned"
    )
      return
    if (!(await this.startupWorkspaceReady(admissionPlan, attempt, fence))) return
    if (!(await this.promptAdmissionAllowed(plan.id, attempt))) return
    const retainedRepair = this.retainedRepairForAttempt(attempt)
    const latestRepair = this.store.latestRetainedRepair<{ attemptID?: unknown }>(
      plan.id,
      attempt.task_id,
    )
    if (latestRepair?.attemptID === attempt.id && !retainedRepair) {
      this.hold(plan, "Retained repair is missing a valid owner/control authorization fence")
      return
    }
    if (retainedRepair && (await this.adoptRunningWorker(plan, attempt, fence))) return
    // A superseded session or prompt never reached the host: it is begun again under the same id.
    const existing = this.store.effects(plan.id).filter((effect) => !effectSuperseded(effect))
    if (
      retainedRepair &&
      !existing.some(
        (effect) =>
          effect.attempt_id === attempt.id &&
          effect.kind === "session" &&
          effect.state === "completed",
      )
    ) {
      this.hold(plan, "Retained repair lost its original native session receipt")
      return
    }
    if (
      !retainedRepair &&
      !existing.some(
        (e) =>
          e.attempt_id === attempt.id &&
          e.kind === "session" &&
          JSON.parse(e.payload).sessionID === attempt.session_id,
      )
    ) {
      if (!(await this.promptAdmissionAllowed(plan.id, attempt))) return
      if (!this.placementCurrent(plan, attempt)) return
      const effect = this.effect(
        plan.id,
        attempt.task_id,
        attempt.id,
        "session",
        { sessionID: attempt.session_id },
        fence,
      )
      try {
        const policy = JSON.parse(attempt.policy)
        const agent = workerAgent(policy.agent ?? "lazers-implementor")
        await this.host.create({
          id: attempt.session_id,
          // Workers are native children of the plan owner: the host renders them as
          // subagent sessions — no composer to derail a running worker, and the status
          // bar carries the session's real agent and model. Managed completion is
          // delivered by the task phase; the host's child settlement report reaches the
          // owner only when an execution fails or is interrupted — a successful turn
          // carries no Job report and stays quiet.
          parentID: plan.owner,
          agent,
          model: attemptModel(this.store, attempt),
          directory: attempt.workspace,
          title: this.sessionTitle(agent, plan.id, [attempt.task_id]),
          attemptID: attempt.id,
        })
        this.receipt(effect, { sessionID: attempt.session_id }, fence)
      } catch (error) {
        this.uncertain(effect, error, fence)
        return
      }
    }
    this.startAuditorReport(attempt, "baseline")
    const repairPrompt = retainedRepair
      ? existing.find(
          (effect) =>
            effect.attempt_id === attempt.id &&
            effect.kind === "prompt" &&
            (() => {
              try {
                return (
                  (JSON.parse(effect.payload) as { repairID?: unknown }).repairID ===
                    retainedRepair.operationID &&
                  (JSON.parse(effect.payload) as { messageID?: unknown }).messageID ===
                    attempt.message_id
                )
              } catch {
                return false
              }
            })(),
        )
      : undefined
    const conflictingPrompt = retainedRepair
      ? existing.find(
          (effect) =>
            effect.attempt_id === attempt.id &&
            effect.kind === "prompt" &&
            (() => {
              try {
                return (
                  (JSON.parse(effect.payload) as { messageID?: unknown }).messageID ===
                  attempt.message_id
                )
              } catch {
                return false
              }
            })(),
        )
      : undefined
    if (retainedRepair && conflictingPrompt && !repairPrompt) {
      this.hold(plan, "Retained repair prompt receipt is not bound to its operation")
      return
    }
    if (retainedRepair && repairPrompt?.state === "failed") {
      this.hold(
        plan,
        "Retained repair prompt was conclusively rejected; explicit review is required",
      )
      return
    }
    if (retainedRepair && repairPrompt && repairPrompt.state !== "completed") {
      this.hold(plan, "Retained repair prompt effect is unresolved; automatic replay is unsafe")
      return
    }
    if (
      !repairPrompt &&
      !existing.some(
        (e) =>
          e.attempt_id === attempt.id &&
          e.kind === "prompt" &&
          JSON.parse(e.payload).messageID === attempt.message_id,
      )
    ) {
      const returning = existing.findLast(
        (e) =>
          e.attempt_id === attempt.id &&
          e.kind === "prompt" &&
          e.state === "completed" &&
          JSON.parse(e.payload).sessionID === attempt.session_id,
      )
      const skillScope = this.store.effectiveScope(attempt.task_id)
      let refreshSkills =
        !returning ||
        JSON.stringify(JSON.parse(returning.payload).skillScope) !== JSON.stringify(skillScope)
      if (returning && this.host.requestCompaction) {
        const model = attemptModel(this.store, attempt)
        const dispatch = await prepareColdDispatch(
          this.store,
          this.host,
          attempt.session_id,
          attempt.message_id,
          (session) =>
            this.placementCurrent(plan, attempt) && sameNativeModel(session.model, model),
          this.core.now,
        )
        refreshSkills ||= dispatch === "compacted"
        if (dispatch === "wait") {
          this.wakeScheduler?.(15_000)
          return
        }
        if (dispatch === "failed") {
          this.hold(
            plan,
            "Native cold-dispatch compaction failed. Inspect the session and resume the task to retry with a fresh input.",
            ["resume", "retry"],
          )
          return
        }
      }
      const evidence: NonNullable<Parameters<VerificationReview["repairFailureBrief"]>[1]> = []
      const missingResult = this.store.hasActivity(plan.id, attempt.task_id, {
        events: ["ATTEMPT_RESUMED"],
        payload: { attemptID: attempt.id, messageID: attempt.message_id, kind: "missing-result" },
      })
      const failureBrief = this.repairFailureBrief(attempt, evidence)
      // Optional source/token work must precede the final admission and journal claim.
      // In particular, retained repair must re-observe native input after this await.
      const prepareGambits = missingResult
        ? undefined
        : await this.repairGambits(attempt, retainedRepair, failureBrief, evidence)
      if (!(await this.promptAdmissionAllowed(plan.id, attempt))) return
      if (!(await this.preparePromptScope(plan, attempt, retainedRepair, fence))) return
      const skills = !missingResult && refreshSkills ? await this.prepareSkills(attempt) : undefined
      // An amendment may have superseded the delivered entry during any of the awaits above.
      if (!this.placementCurrent(plan, attempt) || !scopeInstructionConfirmed(this.core, attempt))
        return
      const effect = this.effect(
        plan.id,
        attempt.task_id,
        attempt.id,
        "prompt",
        {
          sessionID: attempt.session_id,
          messageID: attempt.message_id,
          workspace: attempt.workspace,
          ...(!missingResult && { skillScope }),
          ...(retainedRepair
            ? {
                repairID: retainedRepair.operationID,
                previousMessageID: retainedRepair.previousMessageID,
                nativeInputID: retainedRepair.nativeInputID,
                nativeAssignmentID: retainedRepair.nativeAssignmentID,
                admissionInputID: retainedRepair.admissionInputID,
                repairMessageID: retainedRepair.repairMessageID,
                ...(retainedRepair.continued
                  ? {
                      continuedFromInputID: retainedRepair.nativeInputID,
                      continuedFromOutcome: retainedRepair.terminalOutcome,
                    }
                  : {}),
                defect: retainedRepair.defect,
              }
            : {}),
        },
        fence,
      )
      try {
        const gambits = prepareGambits?.() ?? ""
        const policy = JSON.parse(attempt.policy)
        const selectedPersona = WorkerPersona.safeParse(policy.persona)
        const personaGuidance = selectedPersona.success
          ? `\n\nSelected ${workerPersonaLabels[selectedPersona.data]} persona (advisory, independent of model/provider):\n${workerPersonaOverlay(selectedPersona.data)}`
          : ""
        const assignment = workerTaskAssignment(
          workerAgent(policy.agent ?? "lazers-implementor"),
          attempt.task_id,
          attempt.workspace,
          retainedRepair && {
            defect: retainedRepair.defect,
            interrupted: Boolean(
              retainedRepair.continued && retainedRepair.terminalOutcome === "interrupted",
            ),
          },
        )
        let completionInstructions = ""
        const resumed = policy.completionFailureLimit
          ? this.store.read((db) => completionRow(db, attempt, attempt.message_id))
          : undefined
        if (resumed && ["awaiting_packet", "judging"].includes(resumed.route_state)) {
          completionInstructions =
            "\n" + missingResultReason(policy.completionTool, resumed.route_state)
        } else if (policy.completionFailureLimit) {
          completionInstructions = `\nCall ${policy.completionTool} with the work summary and evidence. After mechanical checks pass: ${selfEvaluationPrompt()} Follow any check diagnostic or feedback. End this turn only when the tool tells you to end.`
        } else if (policy.completionTool) {
          completionInstructions = `\nBefore ending this turn, call ${policy.completionTool} with your summary, selfEvaluation and evidence. Runtime runs acceptance checks. ${policy.inlineChecks ? "Read the tool response. Fix a failure and call again in this turn. End the turn when checks pass." : ""}`
        }
        if (policy.commitHandoff && !resumed) {
          completionInstructions +=
            " Name every task-owned changed path in commitPaths even if you already committed it; name workspace-owned dirt in leaveUncommittedPaths. Supply a Conventional Commit commitMessage when selected dirty edits need a candidate commit. The runtime checks committed work against this attempt's assigned base and preserves unrelated dirt. If unrelated commits moved the workspace, keep the candidate and ask the Architect to resolve or replan; do not reset or cherry-pick."
        }
        // Prompt admission is intentionally repeated after all prompt construction. Gambits,
        // scope preparation and native placement can yield while cancellation, reassignment or a
        // competing task changes the durable assignment. Never send text for that old binding.
        if (!(await this.promptAdmissionAllowed(plan.id, attempt))) {
          this.supersedeEffect(
            effect,
            "Worker prompt admission changed before native dispatch",
            fence,
          )
          this.wakeScheduler?.(0)
          return
        }
        await this.host.prompt({
          sessionID: attempt.session_id,
          id: attempt.message_id,
          directory: attempt.workspace,
          attemptID: attempt.id,
          model: attemptModel(this.store, attempt),
          moveIfNeeded: false,
          text:
            (missingResult
              ? `Finish task ${attempt.task_id} in ${attempt.workspace}. Use lz-get-task if you need the task contract. ${failureBrief.trim()}`
              : assignment +
                completionInstructions +
                failureBrief +
                this.repairWarningBrief(attempt) +
                personaGuidance +
                (skills?.() ?? "") +
                gambits) +
            "\n\n" +
            taskHandoffBrief(this.store, plan.id, [attempt.task_id], { compact: true }),
        })
        this.receipt(
          effect,
          {
            messageID: attempt.message_id,
            taskID: attempt.task_id,
            instructions: "readable; lz-get-task",
            ...(retainedRepair
              ? {
                  repairID: retainedRepair.operationID,
                  repairMessageID: retainedRepair.repairMessageID,
                  ...(retainedRepair.continued
                    ? { continuedFromInputID: retainedRepair.nativeInputID }
                    : {}),
                }
              : {}),
          },
          fence,
        )
      } catch (error) {
        this.uncertain(effect, error, fence)
        return
      }
    }
    if (!(await this.promptAdmissionAllowed(plan.id, attempt))) return
    const started = this.store.fenced(this.owner, fence, (db) => {
      const currentPlan = this.store.plan(plan.id)
      const currentAttempt = this.store.attempts(plan.id).find((item) => item.id === attempt.id)
      const currentNode = this.store.nodes(plan.id).find((item) => item.task_id === attempt.task_id)
      if (
        currentPlan?.state !== "running" ||
        currentAttempt?.state !== "preparing" ||
        currentAttempt.message_id !== attempt.message_id ||
        (retainedRepair
          ? currentNode?.state !== (retainedRepair.continued ? "running" : "ready") ||
            this.retainedRepairForAttempt(currentAttempt)?.operationID !==
              retainedRepair.operationID
          : false)
      )
        return false
      if (retainedRepair && !retainedRepair.continued)
        this.store.move(plan.id, attempt.task_id, "DISPATCH")
      return (
        db
          .query(
            "UPDATE runner_attempts SET state=lz_runner_transition('attempt',state,'running') WHERE id=? AND state='preparing' AND message_id=?",
          )
          .run(attempt.id, attempt.message_id).changes === 1
      )
    })
    if (!started) return
    this.workerEvent(plan, attempt, "WORKER_STARTED", fence)
  }
}
