import { planWorkNodes } from "./task-cancel.ts"
import { remainingIntegrationOrder, settledPlanWorkStates } from "./plan-machine.ts"
import type { RuntimeJournal } from "./runtime-journal.ts"
import type { CheckActivities } from "./check-activities.ts"
import type { AdoptionPreparation } from "./adoption-preparation.ts"
import type { VerificationReview } from "./verification-review.ts"
import type { EffectReconciliation } from "./effect-reconciliation.ts"
import { matchesAttemptWorkerAgent } from "./worker-agent.ts"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fingerprint } from "../identity.ts"
import { FINGERPRINT_V2_PREFIX } from "./identity-store.ts"
import type { TaskProposal } from "../task.ts"
import type { CheckRunProfile } from "../projects/profile-runtime.ts"
import { checkEnvironment } from "./checks.ts"
import { runProfileInstall } from "./retained-verification/isolation.ts"
import type { RetainedCheckProfile } from "./retained-verification/isolation.ts"
import {
  profileDependencyOutputIdentity,
  runProvenProfileInstalls,
} from "./retained-verification/profile-dependency-install.ts"
import {
  artifactUnchanged,
  checkResourcesSettled,
  combineArtifacts,
  combinedArtifactsMatch,
  gitAsync,
  runDeclaredCheck,
  verificationEnvironmentIdentity,
  writeCheckReceipt,
} from "./artifacts.ts"
import { schedulingConflict } from "./scheduling-selection.ts"
import type { RunnerCheckReceipt } from "./artifacts.ts"
import { checkSucceeded } from "./checks.ts"
import { verificationCheckWithDefaults } from "./verification-timeout.ts"
import type { VerificationTimeoutDefaults } from "./verification-timeout.ts"
import { PlanInput } from "./schema.ts"
import type { PlanRow, AttemptRow, AdoptionRow, AdoptionCheckRow } from "./store.ts"
import { canonicalProjectWorktreePath } from "./workspace-location.ts"
import { forgetVerificationActivity, verificationActivityKey } from "./verification-activities.ts"

import type { TaskRuntime } from "./runtime.ts"
import { errorText } from "./runtime-helpers.ts"
import {
  adoptionCheckInputMatches as matchesAdoptionCheckInput,
  adoptionCheckReceiptMatches as matchesAdoptionCheckReceipt,
} from "./integration/adoption-check-evidence.ts"
import {
  reobserveAdoptionCandidate,
  sameAdoptionCandidate,
  type AdoptionCandidateObservation,
} from "./adoption/candidate.ts"

export class AdoptionExecution {
  constructor(
    private readonly runtime: {
      adoptionArtifactScopeViolations: AdoptionPreparation["adoptionArtifactScopeViolations"]
      adoptionWorkerIdle: AdoptionPreparation["adoptionWorkerIdle"]
      checkActivity: CheckActivities["checkActivity"]
      checkProfile: (revisionID?: number) => CheckRunProfile | undefined
      adoptionProfile: (
        adoptionID: string,
        workspace: string,
      ) => { profile?: RetainedCheckProfile; revisionID: number }
      conflictingActiveAttempt: AdoptionPreparation["conflictingActiveAttempt"]
      currentAdoptionInputFingerprint: AdoptionPreparation["currentAdoptionInputFingerprint"]
      dataDirectory: TaskRuntime["dataDirectory"]
      directory: TaskRuntime["directory"]
      effect: RuntimeJournal["effect"]
      host: TaskRuntime["host"]
      missingEvidence: VerificationReview["missingEvidence"]
      outcome: RuntimeJournal["outcome"]
      owner: TaskRuntime["owner"]
      projectID: TaskRuntime["projectID"]
      receipt: RuntimeJournal["receipt"]
      reconcileEffect: EffectReconciliation["reconcileEffect"]
      retainedDependencyInstaller?: (
        input: Parameters<typeof runProfileInstall>[0],
      ) => Promise<void>
      reviewedAdoptionBaseline: AdoptionPreparation["reviewedAdoptionBaseline"]
      startCheckActivity: CheckActivities["startCheckActivity"]
      store: TaskRuntime["store"]
      validArchitect: TaskRuntime["validArchitect"]
      verificationTimeoutDefaults: VerificationTimeoutDefaults
    },
  ) {}

  private adoptionIsLive(adoptionID: string): boolean {
    const adoption = this.runtime.store.adoption(adoptionID)
    const plan = adoption ? this.runtime.store.plan(adoption.plan_id) : undefined
    return Boolean(
      adoption &&
      plan?.state === "blocked" &&
      ["pending", "task-checks", "combined-checks"].includes(adoption.state),
    )
  }

  holdAdoption(
    plan: PlanRow,
    adoptionID: string,
    reason: string,
    state: "pending" | "held" = "held",
    fence: number,
  ) {
    this.runtime.store.fenced(this.runtime.owner, fence, () => {
      const current = this.runtime.store.adoption(adoptionID)
      const currentPlan = this.runtime.store.plan(plan.id)
      if (
        !current ||
        !currentPlan ||
        currentPlan.state === "cancelling" ||
        currentPlan.state === "cancelled" ||
        !["pending", "task-checks", "combined-checks"].includes(current.state)
      )
        return
      if (
        current.state === state &&
        current.hold_reason === reason &&
        currentPlan.reason === reason
      )
        return
      if (
        !this.runtime.store.setAdoptionState(current.id, state, reason, {
          owner: this.runtime.owner,
          value: fence,
        })
      )
        return
      const changed = this.runtime.store.atomic(
        (db) =>
          db
            .query(
              "UPDATE runner_plans SET state=lz_runner_transition('plan',state,'blocked'),reason=?,version=version+1 WHERE id=? AND state='blocked' AND reason IS NOT ?",
            )
            .run(reason, plan.id, reason).changes,
      )
      this.runtime.store.record(plan.id, current.task_id, "DESCENDANT_ADOPTION_HELD", {
        adoptionID,
        reason,
        state,
        planVersionChanged: changed === 1,
      })
    })
  }

  private async validateAdoption(planID: string, adoption: AdoptionRow) {
    const plan = this.runtime.store.plan(planID)
    if (!plan || plan.state !== "blocked") throw new Error("Adoption plan is no longer blocked")
    const owner = await this.runtime.host.session(plan.owner)
    if (!this.runtime.validArchitect(owner))
      throw new Error("Descendant adoption needs a live Architect of this project")
    const input = PlanInput.parse(JSON.parse(plan.body))
    const homeDirectory = this.runtime.store.planWorkspaceDirectory(plan.id)
    const directory = adoption.candidate_workspace || homeDirectory
    const task = this.runtime.store.repository.get(adoption.task_id)
    const node = this.runtime.store
      .nodes(plan.id)
      .find((candidate) => candidate.task_id === adoption.task_id)
    const attempt = this.runtime.store
      .attempts(plan.id)
      .filter((candidate) => candidate.task_id === adoption.task_id)
      .at(-1)
    if (
      !task ||
      !node ||
      !attempt ||
      task.revision !== adoption.task_revision ||
      node.state !== adoption.node_state ||
      node.artifact !== adoption.old_artifact ||
      attempt.id !== adoption.attempt_id ||
      attempt.state !== adoption.attempt_state ||
      attempt.artifact !== adoption.old_artifact
    )
      throw new Error("Task revision, latest attempt, or old artifact changed during adoption")
    if (
      planWorkNodes(this.runtime.store, plan.id).some(
        (candidate) =>
          candidate.task_id !== adoption.task_id &&
          !(settledPlanWorkStates as readonly string[]).includes(candidate.state),
      )
    )
      throw new Error("Combined adoption inputs are no longer fully accepted")
    if (this.runtime.conflictingActiveAttempt(adoption.task_id))
      throw new Error("A conflicting worker prevents descendant adoption")
    if (
      this.runtime.store
        .effects(plan.id)
        .some(
          (effect) =>
            !effect.kind.startsWith("adoption-") &&
            ["intended", "uncertain"].includes(effect.state),
        )
    )
      throw new Error("An uncertain prior effect prevents descendant adoption")
    const competing = this.runtime.store.activeAdoptions().filter((item) => item.id !== adoption.id)
    if (
      competing.some((item) =>
        schedulingConflict(
          {
            shared: false,
            scopes: this.runtime.store.effectiveReservationScope(adoption.task_id),
            workspaceKey: this.runtime.store.planWorkspaceKey(adoption.plan_id),
          },
          {
            shared: false,
            scopes: this.runtime.store.effectiveReservationScope(item.task_id),
            workspaceKey: this.runtime.store.planWorkspaceKey(item.plan_id),
          },
        ),
      )
    )
      throw new Error("A conflicting descendant reservation became active")
    const worker = await this.runtime.host.session(attempt.session_id, { messages: true })
    if (
      !worker ||
      worker.id !== attempt.session_id ||
      worker.projectID !== this.runtime.projectID ||
      worker.directory !== attempt.workspace ||
      !matchesAttemptWorkerAgent(worker.agent, attempt.policy) ||
      worker.archived ||
      worker.metadata?.lazersAttemptID !== attempt.id ||
      !this.runtime.adoptionWorkerIdle(attempt, worker)
    )
      throw new Error("Latest worker activity or control state is not conclusively idle")
    const currentAttempt = this.runtime.store
      .attempts(plan.id)
      .filter((candidate) => candidate.task_id === adoption.task_id)
      .at(-1)
    const currentPlan = this.runtime.store.plan(plan.id)
    if (
      !currentAttempt ||
      currentAttempt.id !== attempt.id ||
      currentAttempt.state !== adoption.attempt_state ||
      currentAttempt.artifact !== adoption.old_artifact ||
      currentAttempt.session_id !== attempt.session_id ||
      currentAttempt.workspace !== attempt.workspace
    )
      throw new Error("Latest task attempt changed during adoption verification")
    if (
      !currentPlan ||
      this.runtime.currentAdoptionInputFingerprint(currentPlan, adoption) !==
        adoption.input_fingerprint
    )
      throw new Error("Task, plan, or authorized scope changed during adoption verification")
    const candidateBinding = await reobserveAdoptionCandidate({
      directory,
      projectDirectory: this.runtime.directory,
      planWorkspace: homeDirectory,
      attemptWorkspace: attempt.workspace,
      targetBranch: adoption.target_branch,
      descendantCommit: adoption.descendant_commit,
      expectedTree: adoption.candidate_tree,
      expectedIndex: adoption.candidate_index || adoption.candidate_tree,
      ...(adoption.candidate_workspace
        ? {
            nativeWorktrees: await this.runtime.host.worktrees(),
            expectedDirectory: adoption.candidate_workspace,
          }
        : {}),
    })
    const candidate = await gitAsync(directory, [
      "rev-parse",
      `${adoption.descendant_commit}^{commit}`,
    ])
    const oldArtifact = await gitAsync(directory, [
      "rev-parse",
      `${adoption.old_artifact}^{commit}`,
    ])
    if (
      candidate !== adoption.descendant_commit ||
      oldArtifact !== adoption.old_artifact ||
      !sameAdoptionCandidate(candidateBinding, {
        directory,
        branch: adoption.target_branch,
        commit: adoption.descendant_commit,
        tree: adoption.candidate_tree,
        index: adoption.candidate_index || adoption.candidate_tree,
      })
    )
      throw new Error("Candidate or index no longer matches the reviewed adoption inputs")
    await gitAsync(directory, ["merge-base", "--is-ancestor", oldArtifact, candidate])
    const reviewedBaseline = await this.runtime.reviewedAdoptionBaseline(
      adoption.target_branch,
      oldArtifact,
      candidate,
      plan.id,
    )
    if (reviewedBaseline !== adoption.reviewed_baseline)
      throw new Error("Reviewed adoption baseline changed during adoption")
    const violations = await this.runtime.adoptionArtifactScopeViolations(
      attempt,
      oldArtifact,
      adoption.target_branch,
    )
    if (violations.length)
      throw new Error(
        `Candidate contains out-of-scope changes: ${violations.slice(0, 20).join(", ")}`,
      )
    const branches = remainingIntegrationOrder(
      input.integrationOrder,
      planWorkNodes(this.runtime.store, plan.id),
    ).map((taskID) => {
      if (taskID === adoption.task_id) return candidate
      const other = this.runtime.store.nodes(plan.id).find((item) => item.task_id === taskID)
      if (!other?.artifact || !["accepted", "incorporated"].includes(other.state))
        throw new Error("Combined adoption requires every other accepted artifact")
      return other.artifact
    })
    const combinedArtifact = await combineArtifacts(directory, input.baseCommit, branches)
    if (
      !adoption.combined_artifact ||
      !(await combinedArtifactsMatch(directory, combinedArtifact, adoption.combined_artifact))
    )
      throw new Error("Combined artifact inputs changed during adoption")
    return { plan, input, task, node, attempt }
  }

  private async ensureAdoptionWorkspace(
    plan: PlanRow,
    adoption: AdoptionRow,
    phase: "task" | "combined",
    base: string,
    fence: number,
  ): Promise<string | undefined> {
    const kind = phase === "task" ? "adoption-task-worktree" : "adoption-combined-worktree"
    const workspaceField = phase === "task" ? adoption.task_workspace : adoption.combined_workspace
    const existing = this.runtime.store.effects(plan.id).find((effect) => {
      if (effect.kind !== kind) return false
      try {
        return JSON.parse(effect.payload).adoptionID === adoption.id
      } catch {
        return false
      }
    })
    if (existing) {
      if (existing.state !== "completed") {
        await this.runtime.reconcileEffect(existing, fence)
        return undefined
      }
      const workspace = workspaceField ?? JSON.parse(existing.receipt!).workspace
      if (!existsSync(workspace) || (await gitAsync(workspace, ["rev-parse", "HEAD"])) !== base)
        throw new Error(`Owned adoption worktree changed; preserve ${workspace}`)
      if (await gitAsync(workspace, ["ls-files", "-u", "-z"]))
        throw new Error(`Owned adoption worktree has unmerged paths; preserve ${workspace}`)
      if (await gitAsync(workspace, ["status", "--porcelain", "--untracked-files=all"])) {
        const declaredChecks =
          phase === "task"
            ? this.runtime.store.repository.get(adoption.task_id)?.proposal.verification
            : PlanInput.parse(JSON.parse(plan.body)).verification
        const rows = this.runtime.store.adoptionChecks(adoption.id, phase)
        const exactReceiptExists = (check: TaskProposal["verification"][number]) => {
          const row = rows.find((candidate) => candidate.check_id === check.id)
          if (!row) return false
          const receiptPath = join(
            this.runtime.dataDirectory,
            "receipts",
            "adoptions",
            adoption.id,
            `${phase}-${check.id}.json`,
          )
          if (
            !this.adoptionCheckInputMatches(adoption, phase, check, row, workspace, base) ||
            row.receipt_path !== receiptPath ||
            row.check_id !== check.id
          )
            return false
          try {
            const receipt =
              row.state === "completed" && row.receipt
                ? (JSON.parse(row.receipt) as RunnerCheckReceipt)
                : existsSync(row.receipt_path)
                  ? (JSON.parse(readFileSync(row.receipt_path, "utf8")) as RunnerCheckReceipt)
                  : undefined
            return Boolean(receipt && this.adoptionCheckReceiptMatches(receipt, row, check))
          } catch {
            return false
          }
        }
        const allChecksHaveReceipts = Boolean(
          declaredChecks?.length &&
          declaredChecks.length === rows.length &&
          declaredChecks.every(exactReceiptExists),
        )
        const checkIsRunning = rows.some((row) => {
          const check = declaredChecks?.find((candidate) => candidate.id === row.check_id)
          if (!check) return false
          const activityIdentity = {
            adoptionID: adoption.id,
            phase,
            checkID: check.id,
            inputFingerprint: row.input_fingerprint,
            workspace: row.workspace,
            artifact: row.artifact,
            receiptPath: row.receipt_path,
          }
          return (
            this.runtime.checkActivity(
              `adoption:${adoption.id}:${phase}:${check.id}`,
              activityIdentity,
            )?.state === "running"
          )
        })
        if (checkIsRunning && !allChecksHaveReceipts) return undefined
        if (!allChecksHaveReceipts)
          throw new Error(`Owned adoption worktree changed; preserve ${workspace}`)
      }
      return workspace
    }
    if (!this.adoptionIsLive(adoption.id)) return undefined
    const workspace = canonicalProjectWorktreePath(
      this.runtime.directory,
      `adoption-${adoption.id}-${phase}`,
    )
    const effect = this.runtime.effect(
      plan.id,
      phase === "task" ? adoption.task_id : null,
      null,
      kind,
      { adoptionID: adoption.id, workspace, base },
      fence,
    )
    if (!this.adoptionIsLive(adoption.id)) {
      this.runtime.store.fenced(this.runtime.owner, fence, (db) =>
        db
          .query(
            "UPDATE runner_effects SET state=lz_runner_transition('effect',state,'failed'),receipt=? WHERE id=? AND state='intended'",
          )
          .run(
            JSON.stringify({
              notSent: true,
              reason: "Adoption was cancelled before worktree creation",
            }),
            effect.id,
          ),
      )
      return undefined
    }
    try {
      const actual = await this.runtime.host.worktree({ directory: workspace, base })
      if (await this.adoptionWorktreeIsUnsafe(plan, actual, base))
        throw new Error("Adoption worktree is not a clean exact-candidate checkout")
      this.runtime.receipt(effect, { workspace: actual, base }, fence)
      this.runtime.store.setAdoptionWorkspace(adoption.id, phase, actual, {
        owner: this.runtime.owner,
        value: fence,
      })
      return this.adoptionIsLive(adoption.id) ? actual : undefined
    } catch (error) {
      this.runtime.store.fenced(this.runtime.owner, fence, (db) =>
        db
          .query(
            "UPDATE runner_effects SET state=lz_runner_transition('effect',state,'uncertain'),receipt=? WHERE id=?",
          )
          .run(JSON.stringify({ error: errorText(error) }), effect.id),
      )
      this.holdAdoption(
        plan,
        adoption.id,
        `Recovery uncertain for ${kind} ${effect.id}: ${errorText(error)}`,
        "pending",
        fence,
      )
      return undefined
    }
  }

  private async adoptionWorktreeIsUnsafe(
    plan: PlanRow,
    workspace: string,
    base: string,
  ): Promise<boolean> {
    return (
      workspace === this.runtime.directory ||
      this.runtime.store.isPlanHomeWorkspace(plan.id, workspace) ||
      (await gitAsync(workspace, ["rev-parse", "HEAD"])) !== base ||
      Boolean(await gitAsync(workspace, ["status", "--porcelain", "--untracked-files=all"])) ||
      Boolean(await gitAsync(workspace, ["ls-files", "-u", "-z"]))
    )
  }

  adoptionCheckReceiptMatches(
    receipt: RunnerCheckReceipt,
    row: AdoptionCheckRow,
    check: TaskProposal["verification"][number],
  ): boolean {
    return matchesAdoptionCheckReceipt(this.runtime.store, receipt, row, check)
  }

  adoptionCheckInputMatches(
    adoption: AdoptionRow,
    phase: "task" | "combined",
    check: TaskProposal["verification"][number],
    row: AdoptionCheckRow,
    workspace: string,
    artifact: string,
  ): boolean {
    return matchesAdoptionCheckInput(
      this.runtime.store,
      adoption,
      row,
      phase,
      check,
      workspace,
      artifact,
    )
  }

  private async runAdoptionChecks(
    plan: PlanRow,
    adoption: AdoptionRow,
    phase: "task" | "combined",
    checks: TaskProposal["verification"],
    workspace: string,
    artifact: string,
    fence: number,
    pinnedProfile?: RetainedCheckProfile,
    pinnedProfileRevisionID?: number,
  ): Promise<RunnerCheckReceipt[] | undefined> {
    const receipts: RunnerCheckReceipt[] = []
    for (const check of checks) {
      if (!this.adoptionIsLive(adoption.id)) return undefined
      const effectiveCheck = verificationCheckWithDefaults(
        check,
        this.runtime.verificationTimeoutDefaults,
      )
      const row = this.runtime.store
        .adoptionChecks(adoption.id, phase)
        .find((item) => item.check_id === check.id)
      const profile = this.runtime.checkProfile(
        pinnedProfileRevisionID ?? pinnedProfile?.revisionID,
      )
      const environmentIdentity = verificationEnvironmentIdentity(profile?.identity)
      const inputFingerprint = `${FINGERPRINT_V2_PREFIX}${fingerprint({
        adoptionID: adoption.id,
        adoptionInputFingerprint: adoption.input_fingerprint,
        phase,
        authoredCheck: check,
        check: effectiveCheck,
        workspace,
        artifact: this.runtime.store.treeRef(artifact),
        environmentIdentity,
      })}`
      const receiptPath = join(
        this.runtime.dataDirectory,
        "receipts",
        "adoptions",
        adoption.id,
        `${phase}-${check.id}.json`,
      )
      const activityID = `adoption:${adoption.id}:${phase}:${check.id}`
      if (row) {
        const activityIdentity = {
          adoptionID: adoption.id,
          phase,
          checkID: check.id,
          inputFingerprint: row.input_fingerprint,
          workspace: row.workspace,
          artifact: row.artifact,
          receiptPath: row.receipt_path,
        }
        // A check whose inputs changed runs again on the current ones.
        const current =
          row.workspace === workspace &&
          row.artifact === artifact &&
          row.environment_identity === environmentIdentity &&
          this.adoptionCheckInputMatches(adoption, phase, check, row, workspace, artifact) &&
          row.receipt_path === receiptPath
        let previous: RunnerCheckReceipt | undefined
        try {
          if (!current) previous = undefined
          else if (row.state === "completed" && row.receipt)
            previous = JSON.parse(row.receipt) as RunnerCheckReceipt
          else if (existsSync(row.receipt_path))
            previous = JSON.parse(readFileSync(row.receipt_path, "utf8")) as RunnerCheckReceipt
        } catch {
          previous = undefined
        }
        // A receipt whose subprocess tree did not settle is not used: the check runs again.
        if (
          previous &&
          checkResourcesSettled(previous) &&
          this.adoptionCheckReceiptMatches(previous, row, effectiveCheck)
        ) {
          if (row.state !== "completed") {
            this.runtime.store.completeAdoptionCheck(adoption.id, phase, check.id, previous, {
              owner: this.runtime.owner,
              value: fence,
            })
          }
          forgetVerificationActivity(
            verificationActivityKey(this.runtime.store.repository.path, activityID),
            fingerprint(activityIdentity),
          )
          receipts.push(previous)
          if (!this.adoptionIsLive(adoption.id)) return undefined
          continue
        }
        const activity = this.runtime.checkActivity(activityID, activityIdentity)
        if (activity?.state === "running") return undefined
        // An interrupted or uncertain check is simply run again.
        forgetVerificationActivity(
          verificationActivityKey(this.runtime.store.repository.path, activityID),
          fingerprint(activityIdentity),
        )
      }
      const candidateClean =
        existsSync(workspace) &&
        (await gitAsync(workspace, ["rev-parse", "HEAD"])) === artifact &&
        !(await gitAsync(workspace, ["status", "--porcelain", "--untracked-files=all"])) &&
        !(await gitAsync(workspace, ["ls-files", "-u", "-z"]))
      if (!candidateClean) {
        this.holdAdoption(
          plan,
          adoption.id,
          `Adoption verification workspace is dirty or not the exact ${phase} artifact`,
          "held",
          fence,
        )
        return undefined
      }
      const checkRow = this.runtime.store.beginAdoptionCheck({
        adoptionID: adoption.id,
        phase,
        checkID: check.id,
        check: effectiveCheck,
        workspace,
        artifact,
        inputFingerprint,
        environmentIdentity,
        receiptPath,
        fence: { owner: this.runtime.owner, value: fence },
      })
      if (!this.adoptionIsLive(adoption.id)) return undefined
      try {
        const activityIdentity = {
          adoptionID: adoption.id,
          phase,
          checkID: check.id,
          inputFingerprint: checkRow.input_fingerprint,
          workspace: checkRow.workspace,
          artifact: checkRow.artifact,
          receiptPath: checkRow.receipt_path,
        }
        this.runtime.startCheckActivity({
          id: activityID,
          identity: activityIdentity,
          metadata: {
            kind: "adoption",
            projectDirectory: this.runtime.directory,
            planID: plan.id,
            activityID,
            adoptionID: adoption.id,
            phase,
            checkID: check.id,
          },
          run: (signal) =>
            runDeclaredCheck(
              workspace,
              artifact,
              effectiveCheck,
              receiptPath,
              profile ? { signal, profile, environmentIdentity } : { signal },
            ),
        })
        return undefined
      } catch (error) {
        this.runtime.store.markAdoptionCheckUncertain(
          adoption.id,
          phase,
          check.id,
          errorText(error),
          {
            owner: this.runtime.owner,
            value: fence,
          },
        )
        this.holdAdoption(
          plan,
          adoption.id,
          `Uncertain adoption check ${phase}:${check.id}: ${errorText(error)}`,
          "pending",
          fence,
        )
        return undefined
      }
    }
    return receipts
  }

  private async prepareAdoptionProfile(
    plan: PlanRow,
    adoption: AdoptionRow,
    phase: "task" | "combined",
    workspace: string,
    artifact: string,
    fence: number,
  ) {
    const { profile, revisionID } = this.runtime.adoptionProfile(adoption.id, workspace)
    if (!profile?.installs.length) return { profile, revisionID }
    const profileCheck = this.runtime.checkProfile(revisionID)
    const environmentIdentity = verificationEnvironmentIdentity(profileCheck?.identity)
    const identity = fingerprint({
      adoptionID: adoption.id,
      phase,
      workspace,
      artifact: this.runtime.store.treeRef(artifact),
      profileRevisionID: profile.revisionID,
      environmentIdentity,
      installs: profile.installs,
    })
    const receiptPath = join(
      this.runtime.dataDirectory,
      "receipts",
      "adoptions",
      adoption.id,
      `${phase}-profile-setup.json`,
    )
    const check = { id: "adoption-profile-setup", command: fingerprint(profile.installs) }
    const payload = { workspace, artifact, identity, receiptPath, check }
    const prior = this.runtime.store.effects(plan.id).findLast((effect) => {
      if (effect.kind !== "adoption-profile-setup") return false
      try {
        return JSON.stringify(JSON.parse(effect.payload)) === JSON.stringify(payload)
      } catch {
        return false
      }
    })
    if (prior?.state === "completed") {
      try {
        const envelope = JSON.parse(prior.receipt ?? "{}") as {
          check?: RunnerCheckReceipt
          setupOutputIdentity?: string
        }
        const outputIdentity = profileDependencyOutputIdentity(workspace)
        if (
          (envelope.setupOutputIdentity ?? envelope.check?.stdout) === outputIdentity &&
          envelope.check?.id === check.id &&
          envelope.check.command === check.command &&
          envelope.check.cwd === workspace &&
          envelope.check.artifact === artifact &&
          envelope.check.inputIdentity === identity &&
          checkSucceeded(envelope.check) &&
          checkResourcesSettled(envelope.check)
        )
          return { profile, revisionID }
      } catch {
        // A completed setup with unreadable or changed outputs must not authorize checks.
      }
      this.holdAdoption(
        plan,
        adoption.id,
        `Adoption ${phase} profile setup output changed; preserve ${workspace}`,
        "held",
        fence,
      )
      return undefined
    }
    if (prior && ["intended", "uncertain", "held"].includes(prior.state)) {
      const activityIdentity = { effectID: prior.id, payload: prior.payload }
      if (this.runtime.checkActivity(prior.id, activityIdentity)?.state === "running")
        return undefined
      await this.runtime.reconcileEffect(prior, fence)
      return undefined
    }
    const effect = this.runtime.effect(
      plan.id,
      adoption.task_id,
      null,
      "adoption-profile-setup",
      payload,
      fence,
    )
    const activityIdentity = { effectID: effect.id, payload: effect.payload }
    const environment = checkEnvironment(
      {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        BUN_INSTALL: process.env.BUN_INSTALL,
        LANG: process.env.LANG,
        LC_ALL: process.env.LC_ALL,
        TZ: process.env.TZ,
        CI: process.env.CI,
        ...Object.fromEntries(
          profile.profile.env.flatMap((name) =>
            process.env[name] === undefined ? [] : [[name, process.env[name]!]],
          ),
        ),
      },
      profile.profile.toolchains,
    )
    this.runtime.startCheckActivity({
      id: effect.id,
      identity: activityIdentity,
      metadata: {
        kind: "effect",
        projectDirectory: this.runtime.directory,
        planID: plan.id,
        effectID: effect.id,
        adoptionID: adoption.id,
        phase,
        activityID: effect.id,
      },
      run: async (signal) => {
        const startedAt = Date.now()
        const receiptBase = {
          id: check.id,
          command: check.command,
          cwd: workspace,
          artifact,
          inputIdentity: identity,
          environmentIdentity,
          startedAt,
        }
        try {
          await runProvenProfileInstalls({
            profile,
            candidateWorkspace: workspace,
            environment,
            signal,
            install: this.runtime.retainedDependencyInstaller ?? runProfileInstall,
          })
          if (signal.aborted || !this.adoptionIsLive(adoption.id))
            throw new Error("Adoption profile setup was cancelled")
          const setupOutputIdentity = profileDependencyOutputIdentity(workspace)
          const receipt: RunnerCheckReceipt = {
            ...receiptBase,
            endedAt: Date.now(),
            exitCode: 0,
            timedOut: false,
            stdout: setupOutputIdentity,
            stderr: "",
          }
          await writeCheckReceipt(receiptPath, receipt)
          this.runtime.receipt(effect, { check: receipt, setupOutputIdentity }, fence)
          return receipt
        } catch (error) {
          if (!signal.aborted) {
            this.runtime.store.fenced(this.runtime.owner, fence, (db) => {
              const changed = db
                .query(
                  "UPDATE runner_effects SET state=lz_runner_transition('effect',state,'failed'),receipt=? WHERE id=? AND state IN ('intended','uncertain','held')",
                )
                .run(
                  JSON.stringify({ error: errorText(error), setup: payload, installed: false }),
                  effect.id,
                ).changes
              if (changed)
                this.runtime.store.record(plan.id, adoption.task_id, "EFFECT_FAILED", {
                  effectID: effect.id,
                  kind: effect.kind,
                  error: errorText(error),
                })
            })
            this.holdAdoption(
              plan,
              adoption.id,
              `Adoption profile setup failed (${phase}): ${errorText(error)}`,
              "pending",
              fence,
            )
          }
          return {
            ...receiptBase,
            endedAt: Date.now(),
            exitCode: null,
            timedOut: false,
            aborted: true,
            stopCause: "cancelled",
            stdout: "",
            stderr: errorText(error),
          }
        }
      },
    })
    return undefined
  }

  async advanceAdoption(plan: PlanRow, initial: AdoptionRow, fence: number) {
    let adoption = this.runtime.store.adoption(initial.id)
    if (!adoption || !this.adoptionIsLive(adoption.id)) return
    let context: Awaited<ReturnType<AdoptionExecution["validateAdoption"]>>
    try {
      context = await this.validateAdoption(plan.id, adoption)
    } catch (error) {
      this.holdAdoption(plan, adoption.id, errorText(error), "held", fence)
      return
    }
    if (!this.adoptionIsLive(adoption.id)) return
    const taskWorkspace = await this.ensureAdoptionWorkspace(
      plan,
      adoption,
      "task",
      adoption.descendant_commit,
      fence,
    )
    if (!taskWorkspace || !this.adoptionIsLive(adoption.id)) return
    const taskSetup = await this.prepareAdoptionProfile(
      plan,
      adoption,
      "task",
      taskWorkspace,
      adoption.descendant_commit,
      fence,
    )
    if (!taskSetup || !this.adoptionIsLive(adoption.id)) return
    this.runtime.store.setAdoptionState(adoption.id, "task-checks", null, {
      owner: this.runtime.owner,
      value: fence,
    })
    adoption = this.runtime.store.adoption(adoption.id)!
    const taskReceipts = await this.runAdoptionChecks(
      plan,
      adoption,
      "task",
      context.task.proposal.verification,
      taskWorkspace,
      adoption.descendant_commit,
      fence,
      taskSetup.profile,
      taskSetup.revisionID,
    )
    if (!taskReceipts || !this.adoptionIsLive(adoption.id)) return
    if (!(await artifactUnchanged(taskWorkspace, adoption.descendant_commit))) {
      this.holdAdoption(
        plan,
        adoption.id,
        "Adopted task candidate changed after its checks; authorize retained repair before capturing fixes",
        "held",
        fence,
      )
      return
    }
    if (
      taskReceipts.some(
        (receipt) =>
          !checkSucceeded(receipt) || receipt.inputIdentity !== adoption!.descendant_commit,
      )
    ) {
      this.holdAdoption(plan, adoption.id, "Task verification command failed", "held", fence)
      return
    }
    try {
      context = await this.validateAdoption(plan.id, adoption)
    } catch (error) {
      this.holdAdoption(plan, adoption.id, errorText(error), "held", fence)
      return
    }
    const combinedWorkspace = await this.ensureAdoptionWorkspace(
      plan,
      adoption,
      "combined",
      adoption.combined_artifact,
      fence,
    )
    if (!combinedWorkspace || !this.adoptionIsLive(adoption.id)) return
    const combinedSetup = await this.prepareAdoptionProfile(
      plan,
      adoption,
      "combined",
      combinedWorkspace,
      adoption.combined_artifact,
      fence,
    )
    if (!combinedSetup || !this.adoptionIsLive(adoption.id)) return
    this.runtime.store.setAdoptionState(adoption.id, "combined-checks", null, {
      owner: this.runtime.owner,
      value: fence,
    })
    adoption = this.runtime.store.adoption(adoption.id)!
    const combinedReceipts = await this.runAdoptionChecks(
      plan,
      adoption,
      "combined",
      context.input.verification,
      combinedWorkspace,
      adoption.combined_artifact,
      fence,
      combinedSetup.profile,
      combinedSetup.revisionID,
    )
    if (!combinedReceipts || !this.adoptionIsLive(adoption.id)) return
    if (!(await artifactUnchanged(combinedWorkspace, adoption.combined_artifact))) {
      this.holdAdoption(
        plan,
        adoption.id,
        "Adopted combined candidate changed after its checks; authorize retained repair before capturing fixes",
        "held",
        fence,
      )
      return
    }
    if (
      combinedReceipts.some(
        (receipt) =>
          !checkSucceeded(receipt) || receipt.inputIdentity !== adoption!.combined_artifact,
      )
    ) {
      this.holdAdoption(plan, adoption.id, "Combined verification command failed", "held", fence)
      return
    }
    try {
      context = await this.validateAdoption(plan.id, adoption)
    } catch (error) {
      this.holdAdoption(plan, adoption.id, errorText(error), "held", fence)
      return
    }
    const taskMissing = await this.runtime.missingEvidence(
      taskWorkspace,
      context.task.proposal.acceptance,
      taskReceipts,
    )
    const combinedMissing = await this.runtime.missingEvidence(
      combinedWorkspace,
      context.input.acceptance,
      combinedReceipts,
    )
    const missing = [
      ...taskMissing.map((item) => `task:${item}`),
      ...combinedMissing.map((item) => `combined:${item}`),
    ]
    if (missing.length) {
      this.holdAdoption(
        plan,
        adoption.id,
        `Required adoption evidence missing: ${missing.join(", ")}`,
        "held",
        fence,
      )
      return
    }
    try {
      context = await this.validateAdoption(plan.id, adoption)
    } catch (error) {
      this.holdAdoption(plan, adoption.id, errorText(error), "held", fence)
      return
    }
    // Sampled concurrently outside the fenced transaction; the transaction
    // re-validates plan, adoption, node and attempt state before publishing.
    const homeDirectory = this.runtime.store.planWorkspaceDirectory(plan.id)
    const publicationDirectory = adoption.candidate_workspace || homeDirectory
    let publicationCandidate: AdoptionCandidateObservation
    try {
      publicationCandidate = await reobserveAdoptionCandidate({
        directory: publicationDirectory,
        projectDirectory: this.runtime.directory,
        planWorkspace: homeDirectory,
        attemptWorkspace: context.attempt.workspace,
        targetBranch: adoption.target_branch,
        descendantCommit: adoption.descendant_commit,
        expectedTree: adoption.candidate_tree,
        expectedIndex: adoption.candidate_index || adoption.candidate_tree,
        ...(adoption.candidate_workspace
          ? {
              nativeWorktrees: await this.runtime.host.worktrees(),
              expectedDirectory: adoption.candidate_workspace,
            }
          : {}),
      })
    } catch (error) {
      this.holdAdoption(plan, adoption.id, errorText(error), "held", fence)
      return
    }
    this.runtime.store.fenced(this.runtime.owner, fence, (db) => {
      const current = this.runtime.store.adoption(adoption!.id)
      const currentPlan = this.runtime.store.plan(plan.id)
      const currentNode = this.runtime.store
        .nodes(plan.id)
        .find((node) => node.task_id === adoption!.task_id)
      const currentAttempt = db
        .query<
          Pick<AttemptRow, "id" | "state" | "artifact" | "session_id" | "workspace">,
          [string, string]
        >(
          `SELECT id,state,artifact,session_id,workspace FROM runner_attempts
           WHERE plan_id=? AND task_id=? ORDER BY number DESC LIMIT 1`,
        )
        .get(plan.id, adoption!.task_id)
      if (
        !current ||
        !currentPlan ||
        currentPlan.state !== "blocked" ||
        currentPlan.version !== context.plan.version ||
        !["pending", "task-checks", "combined-checks"].includes(current.state) ||
        !currentNode ||
        currentNode.state !== adoption!.node_state ||
        currentNode.artifact !== adoption!.old_artifact
      )
        return
      if (
        !currentAttempt ||
        currentAttempt.id !== adoption!.attempt_id ||
        currentAttempt.state !== adoption!.attempt_state ||
        currentAttempt.artifact !== adoption!.old_artifact ||
        currentAttempt.session_id !== context.attempt.session_id ||
        currentAttempt.workspace !== context.attempt.workspace
      ) {
        const reason = "Latest task attempt changed during adoption publication"
        const held = db
          .query(
            `UPDATE runner_adoptions SET state=lz_runner_transition('adoption',state,'held'),hold_reason=?,updated_at=?
             WHERE id=? AND state IN ('pending','task-checks','combined-checks')`,
          )
          .run(reason, Date.now(), adoption!.id).changes
        if (!held) return
        db.query(
          "UPDATE runner_plans SET state=lz_runner_transition('plan',state,'blocked'),reason=?,version=version+1 WHERE id=? AND state='blocked'",
        ).run(reason, plan.id)
        this.runtime.store.record(plan.id, adoption!.task_id, "DESCENDANT_ADOPTION_HELD", {
          adoptionID: adoption!.id,
          reason,
          attemptID: currentAttempt?.id ?? null,
          attemptState: currentAttempt?.state ?? null,
        })
        return
      }
      if (
        !sameAdoptionCandidate(publicationCandidate, {
          directory: publicationDirectory,
          branch: adoption!.target_branch,
          commit: adoption!.descendant_commit,
          tree: adoption!.candidate_tree,
          index: adoption!.candidate_index || adoption!.candidate_tree,
        })
      )
        return
      const activeWorker = this.runtime.conflictingActiveAttempt(adoption!.task_id)
      if (activeWorker) {
        const reason = "A conflicting worker prevents descendant adoption publication"
        const held = db
          .query(
            `UPDATE runner_adoptions SET state=lz_runner_transition('adoption',state,'held'),hold_reason=?,updated_at=?
             WHERE id=? AND state IN ('pending','task-checks','combined-checks')`,
          )
          .run(reason, Date.now(), adoption!.id).changes
        if (!held) return
        db.query(
          "UPDATE runner_plans SET state=lz_runner_transition('plan',state,'blocked'),reason=?,version=version+1 WHERE id=? AND state='blocked'",
        ).run(reason, plan.id)
        this.runtime.store.record(plan.id, adoption!.task_id, "DESCENDANT_ADOPTION_HELD", {
          adoptionID: adoption!.id,
          reason,
          activeAttemptID: activeWorker.id,
        })
        return
      }
      if (currentNode.state === "accepted") {
        db.query(
          "UPDATE runner_nodes SET artifact=?,version=version+1 WHERE plan_id=? AND task_id=? AND state='accepted' AND artifact=?",
        ).run(adoption!.descendant_commit, plan.id, adoption!.task_id, adoption!.old_artifact)
      } else {
        db.query(
          "UPDATE runner_nodes SET artifact=? WHERE plan_id=? AND task_id=? AND state=? AND artifact=?",
        ).run(
          adoption!.descendant_commit,
          plan.id,
          adoption!.task_id,
          adoption!.node_state,
          adoption!.old_artifact,
        )
        this.runtime.store.move(plan.id, adoption!.task_id, "ADOPT_ACCEPT")
      }
      this.runtime.store.record(plan.id, adoption!.task_id, "DESCENDANT_ADOPTED", {
        adoptionID: adoption!.id,
        attemptID: adoption!.attempt_id,
        oldArtifact: adoption!.old_artifact,
        descendantCommit: adoption!.descendant_commit,
        targetBranch: adoption!.target_branch,
        landingHead: adoption!.landing_head,
        ...(adoption!.candidate_workspace
          ? {
              candidateWorkspace: adoption!.candidate_workspace,
              candidateBranch: adoption!.target_branch,
              candidateCommit: adoption!.descendant_commit,
              candidateTree: adoption!.candidate_tree,
              candidateIndex: adoption!.candidate_index || adoption!.candidate_tree,
            }
          : {}),
        reason: adoption!.reason,
        taskChecks: taskReceipts,
        combinedChecks: combinedReceipts,
      })
      const changed = db
        .query(
          `UPDATE runner_adoptions SET state=lz_runner_transition('adoption',state,'accepted'),hold_reason=NULL,updated_at=?
           WHERE id=? AND state IN ('pending','task-checks','combined-checks')`,
        )
        .run(Date.now(), adoption!.id).changes
      if (!changed) return
      db.query(
        "UPDATE runner_plans SET state=lz_runner_transition('plan',state,'accepted'),reason=NULL,artifact=?,version=version+1 WHERE id=? AND state='blocked'",
      ).run(adoption!.combined_artifact, plan.id)
      this.runtime.store.record(plan.id, null, "PLAN_ACCEPTED", {
        artifact: adoption!.combined_artifact,
        checks: combinedReceipts,
        adoptionID: adoption!.id,
        taskArtifact: adoption!.descendant_commit,
      })
      this.runtime.outcome(
        plan.id,
        {
          status: "accepted",
          artifact: adoption!.combined_artifact,
          evidence: combinedReceipts,
          taskIDs: context.input.integrationOrder,
          adoptionID: adoption!.id,
        },
        true,
      )
    })
  }
}
