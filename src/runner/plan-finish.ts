import { assignTaskPhase, taskPhase } from "./task-phase.ts"
import { cancelledSharedSources } from "./plan-shared-sources.ts"
import {
  sameVerificationCheckIdentity,
  errorText,
  effectSuperseded,
  fallowAcceptance,
} from "./runtime-helpers.ts"
import { isTakeoverAttempt } from "../recovery/detector.ts"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { effectiveVerificationCheck, verificationReceiptDeadline } from "./verification-timeout.ts"
import {
  artifactUnchanged,
  canonicalCombinedArtifact,
  combineArtifacts,
  gitAsync,
} from "./artifacts.ts"
import type { RunnerCheckReceipt } from "./artifacts.ts"
import { checkSucceeded } from "./checks.ts"
import { PlanInput } from "./schema.ts"
import { planWorkDecision, remainingIntegrationOrder } from "./plan-machine.ts"
import { planWorkNodes } from "./task-cancel.ts"
import type { NodeRow, PlanRow } from "./store.ts"
import { canonicalProjectWorktreePath } from "./workspace-location.ts"
import type { CheckActivities } from "./check-activities.ts"
import type { RuntimeJournal } from "./runtime-journal.ts"
import type { VerificationReview } from "./verification-review.ts"
import type { RuntimeCore } from "./runtime-core.ts"
import { CodeReviewIntegrationTargetStore } from "../code-review/integrations/target-store.ts"
import { resolvePlanFinishSource } from "./plan-workspace/finish-source.ts"

/** What `PlanFinish` reads from the coordinator and its sibling modules; calls are lazy arrows. */
export type PlanFinishDeps = {
  effect: RuntimeJournal["effect"]
  hold: RuntimeJournal["hold"]
  outcome: RuntimeJournal["outcome"]
  receipt: RuntimeJournal["receipt"]
  uncertain: RuntimeJournal["uncertain"]
  supersedeEffect: RuntimeJournal["supersedeEffect"]
  checkActivity: CheckActivities["checkActivity"]
  startCheckActivity: CheckActivities["startCheckActivity"]
  runVerificationCheck: CheckActivities["runVerificationCheck"]
  verificationDeadline: CheckActivities["verificationDeadline"]
  verificationTarget: CheckActivities["verificationTarget"]
  missingEvidence: VerificationReview["missingEvidence"]
  planFallowReview: VerificationReview["planFallowReview"]
  retainedRepairGeneration: (planID: string, taskID?: string) => string | undefined
}

/**
 * Plan finish: the combined plan check and graph verification, the plan Fallow review, and the
 * transition to accepted. Moved out of `TaskRuntime` without rewriting; the private aliases below
 * keep the member body identical to what it was.
 */
export class PlanFinish {
  private readonly effect: PlanFinishDeps["effect"]
  private readonly hold: PlanFinishDeps["hold"]
  private readonly outcome: PlanFinishDeps["outcome"]
  private readonly receipt: PlanFinishDeps["receipt"]
  private readonly supersedeEffect: PlanFinishDeps["supersedeEffect"]
  private readonly uncertain: PlanFinishDeps["uncertain"]
  private readonly checkActivity: PlanFinishDeps["checkActivity"]
  private readonly startCheckActivity: PlanFinishDeps["startCheckActivity"]
  private readonly runVerificationCheck: PlanFinishDeps["runVerificationCheck"]
  private readonly verificationDeadline: PlanFinishDeps["verificationDeadline"]
  private readonly verificationTarget: PlanFinishDeps["verificationTarget"]
  private readonly missingEvidence: PlanFinishDeps["missingEvidence"]
  private readonly planFallowReview: PlanFinishDeps["planFallowReview"]
  private readonly retainedRepairGeneration: PlanFinishDeps["retainedRepairGeneration"]

  constructor(
    private readonly core: RuntimeCore,
    deps: PlanFinishDeps,
  ) {
    this.checkActivity = (...args) => deps.checkActivity(...args)
    this.effect = (...args) => deps.effect(...args)
    this.hold = (...args) => deps.hold(...args)
    this.missingEvidence = (...args) => deps.missingEvidence(...args)
    this.outcome = (...args) => deps.outcome(...args)
    this.planFallowReview = (...args) => deps.planFallowReview(...args)
    this.receipt = (...args) => deps.receipt(...args)
    this.retainedRepairGeneration = (...args) => deps.retainedRepairGeneration(...args)
    this.runVerificationCheck = (...args) => deps.runVerificationCheck(...args)
    this.startCheckActivity = (...args) => deps.startCheckActivity(...args)
    this.uncertain = (...args) => deps.uncertain(...args)
    this.supersedeEffect = (...args) => deps.supersedeEffect(...args)
    this.verificationDeadline = (...args) => deps.verificationDeadline(...args)
    this.verificationTarget = (...args) => deps.verificationTarget(...args)
  }

  private get host() {
    return this.core.host
  }

  private get owner() {
    return this.core.owner
  }

  private get directory() {
    return this.core.directory
  }

  private get store() {
    return this.core.store
  }

  private get dataDirectory() {
    return this.core.dataDirectory
  }

  private async finishTargetBase(
    plan: PlanRow,
    input: ReturnType<typeof PlanInput.parse>,
  ): Promise<string | undefined> {
    const targetStore = new CodeReviewIntegrationTargetStore(this.store.repository)
    const targets = input.integrationOrder.flatMap((taskID) => {
      const target = targetStore.targetForTask(taskID)
      return target ? [target] : []
    })
    const source = await resolvePlanFinishSource({
      directory: this.directory,
      projectID: this.core.projectID,
      baseCommit: input.baseCommit,
      targets,
    })
    const current = this.store.plan(plan.id)
    if (current?.state !== "running" || current.version !== plan.version) return undefined
    if (source.status === "target-unavailable") {
      this.hold(plan, `Plan integration target unavailable: ${source.reason}`)
      return undefined
    }
    return source.base
  }

  private async prepareFinishInputs(
    plan: PlanRow,
    input: ReturnType<typeof PlanInput.parse>,
  ): Promise<
    | {
        nodes: NodeRow[]
        branches: string[]
        combinedBase: string
      }
    | undefined
  > {
    const nodes = this.store.nodes(plan.id)
    const branches = input.integrationOrder.flatMap((taskID) => {
      const node = nodes.find((candidate) => candidate.task_id === taskID)
      return node?.artifact ? [node.artifact] : []
    })
    if (branches.length !== input.integrationOrder.length) {
      this.hold(plan, "An accepted task artifact is missing from the integration order")
      return undefined
    }
    const combinedBase = await this.finishTargetBase(plan, input)
    if (!combinedBase) return undefined
    return { nodes, branches, combinedBase }
  }

  private async startFinish(plan: PlanRow) {
    const current = this.store.plan(plan.id)
    if (current?.state !== "running") return undefined
    if (
      current.version !== plan.version ||
      planWorkDecision(
        {
          nodes: planWorkNodes(this.store, plan.id),
          selected: 0,
          outstanding: 0,
          reservations: 0,
          paused: false,
        },
        current.state,
      )?.kind !== "finish"
    )
      return undefined
    const verificationPlanVersion = current.version
    const sourceGeneration = this.retainedRepairGeneration(plan.id)
    const input = PlanInput.parse(JSON.parse(plan.body))
    input.integrationOrder = remainingIntegrationOrder(
      input.integrationOrder,
      planWorkNodes(this.store, plan.id),
    )
    const claimed = this.store.atomic((db) => {
      if (
        input.integrationOrder.some((id) => {
          const assignment = taskPhase(db, id)
          return (
            assignment &&
            !["available", "decision"].includes(assignment.phase) &&
            !(assignment.phase === "combinedChecks" && assignment.operation_id === plan.id)
          )
        })
      )
        return false
      for (const id of input.integrationOrder)
        assignTaskPhase(db, plan.id, id, "combinedChecks", plan.id, null)
      return true
    })
    if (!claimed) return undefined
    const finishInputs = await this.prepareFinishInputs(plan, input)
    if (!finishInputs) return undefined
    return { verificationPlanVersion, sourceGeneration, input, ...finishInputs }
  }

  /** Where a check of this combined pass has already failed, while that workspace exists. */
  private failedCombinedWorkspace(
    planID: string,
    checks: readonly { id: string }[],
    artifact: string,
    sourceGeneration: string | undefined,
    verificationEpoch: number,
  ): string | undefined {
    return this.store.read((db) => {
      const newest = db.query<
        { workspace: string; receipt: string },
        [string, string, string, string, number]
      >(
        `SELECT json_extract(payload,'$.workspace') AS workspace,receipt FROM runner_effects
         WHERE plan_id=? AND kind=? AND state='completed' AND receipt IS NOT NULL
           AND json_extract(payload,'$.artifact')=?
           AND coalesce(json_extract(payload,'$.sourceGeneration'),'')=?
           AND coalesce(json_extract(payload,'$.verificationEpoch'),0)=?
         ORDER BY rowid DESC LIMIT 1`,
      )
      for (const check of checks) {
        const row = newest.get(
          planID,
          `graph-verify:${check.id}`,
          artifact,
          sourceGeneration ?? "",
          verificationEpoch,
        )
        const result = row && (JSON.parse(row.receipt) as { check: RunnerCheckReceipt }).check
        if (row && result && !checkSucceeded(result) && existsSync(row.workspace))
          return row.workspace
      }
      return undefined
    })
  }

  async finish(plan: PlanRow, fence: number) {
    const start = await this.startFinish(plan)
    if (!start) return
    const { verificationPlanVersion, sourceGeneration, input, nodes, branches, combinedBase } =
      start
    const reconcileTransition = this.store.latestTransition<Record<string, unknown>>(
      plan.id,
      null,
      "RECONCILE_REQUESTED",
    )
    const verificationEpoch =
      typeof reconcileTransition?.verificationEpoch === "number"
        ? reconcileTransition.verificationEpoch
        : 0
    const acceptedNodesCurrent = () => {
      const currentPlan = this.store.plan(plan.id)
      const currentNodes = this.store.nodes(plan.id)
      return Boolean(
        currentPlan?.state === "running" &&
        currentPlan.version === verificationPlanVersion &&
        this.retainedRepairGeneration(plan.id) === sourceGeneration &&
        input.integrationOrder.every((taskID) => {
          const previous = nodes.find((node) => node.task_id === taskID)
          const currentNode = currentNodes.find((node) => node.task_id === taskID)
          return Boolean(
            previous?.artifact &&
            ["accepted", "incorporated"].includes(previous.state) &&
            currentNode?.artifact === previous.artifact &&
            ["accepted", "incorporated"].includes(currentNode.state),
          )
        }),
      )
    }
    let artifact = ""
    const acceptedInputsCurrent = () => acceptedNodesCurrent()
    try {
      artifact = await canonicalCombinedArtifact(
        this.directory,
        await combineArtifacts(this.directory, combinedBase, branches),
        [],
      )
    } catch (error) {
      if (!acceptedNodesCurrent()) return
      this.hold(plan, `Combined artifact conflict: ${errorText(error)}`)
      return
    }
    if (!acceptedNodesCurrent()) return
    const attempts = this.store.attempts(plan.id)
    const shared =
      JSON.parse(plan.body).workspaceMode === undefined
        ? Boolean(
            attempts.at(-1) && this.store.isPlanHomeWorkspace(plan.id, attempts.at(-1)!.workspace),
          )
        : input.workspaceMode === "shared"
    // A shared home verifies in place only while it holds exactly this artifact; otherwise the
    // checks run in their own worktree and the user's checkout is left alone.
    const home = this.core.planWorkspaceDirectory(plan.body)
    let workspace = home
    // A failed check is decided where it ran: what it wrote there does not move the pass elsewhere.
    const failedIn = this.failedCombinedWorkspace(
      plan.id,
      input.verification,
      artifact,
      sourceGeneration,
      verificationEpoch,
    )
    if (failedIn) workspace = failedIn
    else if (!shared || !existsSync(home) || !(await artifactUnchanged(home, artifact))) {
      const existing = this.store
        .effects(plan.id)
        .find(
          (effect) =>
            effect.kind === "graph-worktree" &&
            effect.state === "completed" &&
            JSON.parse(effect.payload).base === artifact,
        )
      const matchingAttempt = attempts.find(
        (attempt) => attempt.state === "accepted" && attempt.artifact === artifact,
      )
      if (existing) workspace = JSON.parse(existing.receipt!).workspace
      else if (
        matchingAttempt &&
        existsSync(matchingAttempt.workspace) &&
        (await artifactUnchanged(matchingAttempt.workspace, artifact))
      )
        workspace = matchingAttempt.workspace
      else {
        const proposed = canonicalProjectWorktreePath(this.directory, crypto.randomUUID())
        const effect = this.effect(
          plan.id,
          null,
          null,
          "graph-worktree",
          { workspace: proposed, base: artifact },
          fence,
        )
        try {
          const actual = await this.host.worktree({ directory: proposed, base: artifact })
          if ((await gitAsync(actual, ["rev-parse", "HEAD"])) !== artifact)
            throw new Error("Combined worktree did not use the accepted artifact")
          this.receipt(effect, { workspace: actual, base: artifact }, fence)
          workspace = actual
        } catch (error) {
          this.uncertain(effect, error, fence)
          return
        }
      }
    }
    // Prior effects are kept; an interrupted or uncertain run is superseded and run again.
    const receipts: RunnerCheckReceipt[] = []
    for (const check of input.verification) {
      const deadline = this.verificationDeadline(
        this.verificationTarget(plan, "combined", check, artifact, null, null, null),
      )
      const effectiveCheck = effectiveVerificationCheck(check, deadline)
      if (!acceptedInputsCurrent()) return
      const existing = this.store.effects(plan.id).find((e) => {
        if (e.kind !== `graph-verify:${check.id}`) return false
        if (effectSuperseded(e)) return false
        try {
          const payload = JSON.parse(e.payload) as {
            artifact?: unknown
            workspace?: unknown
            sourceGeneration?: unknown
            verificationEpoch?: number
            check?: unknown
          }
          const previous =
            e.state === "completed" && e.receipt
              ? (JSON.parse(e.receipt) as { check?: RunnerCheckReceipt }).check
              : undefined
          return (
            payload.artifact === artifact &&
            payload.workspace === workspace &&
            (payload.sourceGeneration ?? undefined) === sourceGeneration &&
            ((payload.verificationEpoch ?? 0) === verificationEpoch ||
              (previous !== undefined && checkSucceeded(previous))) &&
            sameVerificationCheckIdentity(payload.check, effectiveCheck)
          )
        } catch {
          return false
        }
      })
      if (existing && existing.state !== "completed") {
        const activity = this.checkActivity(existing.id, {
          effectID: existing.id,
          payload: existing.payload,
        })
        if (activity?.state === "running" || activity?.state === "completed") return
        // A check reads the candidate: an interrupted or uncertain run is simply run again.
        this.supersedeEffect(existing, `Combined verification ${check.id} runs again`, fence)
      }
      if (existing?.state === "completed") {
        receipts.push(JSON.parse(existing.receipt!).check)
        continue
      }
      // A run again never overwrites the receipt an earlier run left.
      const earlierRuns = this.store
        .effects(plan.id)
        .filter((e) => e.kind === `graph-verify:${check.id}`).length
      const receiptPath = join(
        this.dataDirectory,
        "receipts",
        plan.id,
        `${check.id}-${artifact}${sourceGeneration ? `-${sourceGeneration}` : ""}${verificationEpoch ? `-${verificationEpoch}` : ""}${earlierRuns ? `-run${earlierRuns}` : ""}.json`,
      )
      const effect = this.effect(
        plan.id,
        null,
        null,
        `graph-verify:${check.id}`,
        {
          workspace,
          artifact,
          identity: artifact,
          check: effectiveCheck,
          authoredCheck: check,
          participantTaskIDs: input.integrationOrder,
          verificationDeadline: verificationReceiptDeadline(deadline),
          receiptPath,
          ...(sourceGeneration ? { sourceGeneration } : {}),
          ...(verificationEpoch ? { verificationEpoch } : {}),
        },
        fence,
      )
      try {
        this.startCheckActivity({
          id: effect.id,
          identity: { effectID: effect.id, payload: effect.payload },
          metadata: {
            kind: "effect",
            projectDirectory: this.directory,
            planID: plan.id,
            effectID: effect.id,
            receiptPath,
          },
          run: (signal) =>
            this.runVerificationCheck(workspace, artifact, check, deadline, receiptPath, {
              signal,
            }),
        })
        return
      } catch (error) {
        this.uncertain(effect, error, fence)
        return
      }
    }
    if (receipts.some((r) => !checkSucceeded(r))) {
      // An Architect's accepted takeover result is corrected by the Architect: it resubmits.
      const takenOver = this.store
        .attempts(plan.id)
        .some((attempt) => attempt.state === "accepted" && isTakeoverAttempt(attempt.policy))
      this.hold(
        plan,
        "Combined artifact verification failed",
        takenOver ? ["takeover-submit", "audit", "reconcile", "cancel"] : undefined,
      )
      return
    }
    const planFallow = await this.planFallowReview(
      plan,
      {
        workspace,
        artifact,
        baseCommit: input.baseCommit,
        sourceGeneration,
        verificationEpoch,
        participantTaskIDs: input.integrationOrder,
      },
      fence,
    )
    if (planFallow === "pending") return
    const unchanged = await artifactUnchanged(workspace, artifact)
    if (!acceptedInputsCurrent()) return
    if (!unchanged) {
      this.hold(plan, "Combined candidate changed after verification")
      return
    }
    const missing = await this.missingEvidence(workspace, input.acceptance, receipts)
    if (!acceptedInputsCurrent()) return
    if (missing.length) {
      this.hold(plan, `Combined artifact evidence missing: ${missing.join(", ")}`)
      return
    }
    this.store.fenced(this.owner, fence, (db) => {
      if (!acceptedInputsCurrent()) return
      db.query(
        "UPDATE runner_plans SET state=lz_runner_transition('plan',state,'accepted'),artifact=?,version=version+1 WHERE id=?",
      ).run(artifact, plan.id)
      const shared = cancelledSharedSources(this.store, plan.id)
      const retained = shared.length ? { cancelledSharedWork: shared } : {}
      this.store.record(plan.id, null, "PLAN_ACCEPTED", {
        ...retained,
        artifact,
        checks: receipts,
        ...fallowAcceptance(planFallow),
      })
      this.outcome(
        plan.id,
        {
          status: "accepted",
          ...retained,
          artifact,
          evidence: receipts,
          taskIDs: input.integrationOrder,
          ...fallowAcceptance(planFallow),
        },
        true,
      )
    })
  }
}
