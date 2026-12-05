import { requireTaskResult } from "./task-completion.ts"
import { planWorkNodes } from "./task-cancel.ts"
import { remainingIntegrationOrder, settledPlanWorkStates } from "./plan-machine.ts"
import type { AdoptionSeed } from "./runtime-helpers.ts"
import { matchesAttemptWorkerAgent } from "./worker-agent.ts"

import { fingerprint } from "../identity.ts"
import {
  combineArtifacts,
  gitAsync,
  reviewedScopeBase,
  verificationEnvironmentIdentity,
} from "./artifacts.ts"
import { schedulingConflict } from "./scheduling-selection.ts"
import { protectedPaths } from "./scope.ts"
import { FINGERPRINT_V2_PREFIX, isFingerprintV2 } from "./identity-store.ts"
import type { HostSession } from "./host.ts"
import { PlanInput } from "./schema.ts"
import type { CommandInput as PlanCommand } from "./schema.ts"
import type { PlanRow, AttemptRow, AdoptionRow, RunnerStore } from "./store.ts"
import type { ArchitectOwnership } from "./architect-ownership.ts"
import type { WorkerObservation } from "./worker-observation.ts"
import type { RuntimeCore } from "./runtime-core.ts"
import { planJoin } from "./identity-read.ts"
import { observeAdoptionCandidate } from "./adoption/candidate.ts"

/** What `AdoptionPreparation` reads from the coordinator and its sibling modules; calls are lazy arrows. */
/** Integration events read per page when looking for the reviewed baseline. */
const INTEGRATION_PAGE = 50
type IntegrationBaselineRow = { id: number; artifact: unknown; head: unknown }

export type AdoptionPreparationDeps = {
  backgroundBlockReason: WorkerObservation["backgroundBlockReason"]
  validArchitect: ArchitectOwnership["validArchitect"]
}

/** Recompute persisted adoption input identity wherever accepted adoption evidence is consumed. */
export function currentAdoptionInputFingerprint(
  store: RunnerStore,
  projectID: string,
  plan: PlanRow,
  adoption: AdoptionRow,
): string {
  return adoptionInputFingerprint(
    store,
    projectID,
    {
      plan,
      originalPlanVersion: adoption.plan_version,
      taskID: adoption.task_id,
      taskRevision: adoption.task_revision,
      attemptID: adoption.attempt_id,
      nodeState: adoption.node_state,
      attemptState: adoption.attempt_state,
      oldArtifact: adoption.old_artifact,
      descendantCommit: adoption.descendant_commit,
      targetBranch: adoption.target_branch,
      landingHead: adoption.landing_head,
      reviewedBaseline: adoption.reviewed_baseline,
      candidateTree: adoption.candidate_tree,
      ...(adoption.candidate_workspace
        ? {
            candidateWorkspace: adoption.candidate_workspace,
            candidateIndex: adoption.candidate_index || adoption.candidate_tree,
          }
        : {}),
      combinedArtifact: adoption.combined_artifact,
      reason: adoption.reason,
      environmentIdentity: adoption.environment_identity,
    },
    isFingerprintV2(adoption.input_fingerprint) ? "v2" : "v1",
  )
}

/**
 * Adoption preparation: the versioned input fingerprint, the reviewed baseline and scope checks for
 * an adopted descendant, worker idleness, and preparing the adoption. Moved out of `TaskRuntime`
 * without rewriting; the private aliases below keep the member bodies identical to what they were.
 */
export class AdoptionPreparation {
  private readonly backgroundBlockReason: AdoptionPreparationDeps["backgroundBlockReason"]
  private readonly validArchitect: AdoptionPreparationDeps["validArchitect"]

  constructor(
    private readonly core: RuntimeCore,
    deps: AdoptionPreparationDeps,
  ) {
    this.backgroundBlockReason = (...args) => deps.backgroundBlockReason(...args)
    this.validArchitect = deps.validArchitect
  }

  private get store() {
    return this.core.store
  }

  private get projectID() {
    return this.core.projectID
  }

  private get host() {
    return this.core.host
  }

  private get directory() {
    return this.core.directory
  }

  /**
   * Versioned. `v1` (no prefix) hashes commit SHAs and stays valid for rows
   * already stored. `v2:` hashes tree OIDs and stable ids, so rewriting history
   * cannot invalidate it. New rows use v2; stored rows keep the version they
   * were written with.
   */
  adoptionInputFingerprint(input: AdoptionFingerprintInput, version: "v1" | "v2" = "v2") {
    return adoptionInputFingerprint(this.store, this.projectID, input, version)
  }
  currentAdoptionInputFingerprint(plan: PlanRow, adoption: AdoptionRow) {
    return currentAdoptionInputFingerprint(this.store, this.projectID, plan, adoption)
  }
  conflictingActiveAttempt(taskID: string): AttemptRow | undefined {
    const scope = this.store.effectiveReservationScope(taskID)
    const execution = this.store.execution(taskID)
    if (!execution) return undefined
    const workspaceKey = this.store.planWorkspaceKey(execution.planID)
    return this.store.activeProjectAttempts().find((attempt) => {
      if (!["preparing", "running", "verifying"].includes(attempt.state)) return false
      const reservationKey = this.store.planWorkspaceKey(attempt.plan_id)
      return schedulingConflict(
        {
          shared: false,
          scopes: scope,
          workspaceKey,
          prTargetID: this.store.prTargetID(taskID),
        },
        {
          shared: this.store.isPlanHomeWorkspace(attempt.plan_id, attempt.workspace),
          scopes: this.store.effectiveReservationScope(attempt.task_id),
          workspaceKey: reservationKey,
          prTargetID: this.store.prTargetID(attempt.task_id),
        },
      )
    })
  }
  async reviewedAdoptionBaseline(
    targetBranch: string,
    oldArtifact: string,
    candidate: string,
    planID?: string,
  ) {
    const directory = this.planWorkspaceDirectory(planID)
    const firstParentIndex = await this.firstParentIndex(directory, candidate)
    let before = Number.MAX_SAFE_INTEGER
    for (;;) {
      const page = this.integrationBaselinePage(targetBranch, candidate, before)
      const baseline = await this.qualifyingIntegrationHead(
        directory,
        oldArtifact,
        page,
        firstParentIndex,
      )
      if (baseline) return baseline
      if (page.length < INTEGRATION_PAGE) return oldArtifact
      before = page.at(-1)!.id
    }
  }
  private async firstParentIndex(directory: string, candidate: string) {
    const firstParent = (await gitAsync(directory, ["rev-list", "--first-parent", candidate]))
      .split(/\s+/)
      .filter(Boolean)
    return new Map(firstParent.map((commit, index) => [commit, index]))
  }
  private integrationBaselinePage(
    targetBranch: string,
    candidate: string,
    before: number,
  ): IntegrationBaselineRow[] {
    return this.store.read((db) =>
      db
        .query<IntegrationBaselineRow, [string, string, string, number, number]>(
          `SELECT t.id,json_extract(t.payload,'$.artifact') AS artifact,
             json_extract(t.payload,'$.head') AS head
           FROM runner_transitions t JOIN runner_plans p ON ${planJoin(db, "runner_transitions", "t", "p.id")}
           WHERE p.project_directory=?
             AND t.event IN ('INTEGRATION_RECORDED','TASK_INTEGRATION_RECORDED')
             AND json_valid(t.payload) AND json_extract(t.payload,'$.branch')=?
             AND json_extract(t.payload,'$.head')<>? AND t.id<?
           ORDER BY t.id DESC LIMIT ?`,
        )
        .all(this.directory, targetBranch, candidate, before, INTEGRATION_PAGE),
    )
  }
  private async qualifyingIntegrationHead(
    directory: string,
    oldArtifact: string,
    page: readonly IntegrationBaselineRow[],
    firstParentIndex: ReadonlyMap<string, number>,
  ): Promise<string | undefined> {
    const commit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
    for (const row of page) {
      if (
        typeof row.artifact !== "string" ||
        typeof row.head !== "string" ||
        !commit.test(row.artifact) ||
        !commit.test(row.head) ||
        !firstParentIndex.has(row.head)
      )
        continue
      if (await this.integrationDescendsFrom(directory, oldArtifact, row.artifact, row.head))
        return row.head
    }
    return undefined
  }
  private async integrationDescendsFrom(
    directory: string,
    oldArtifact: string,
    artifact: string,
    head: string,
  ): Promise<boolean> {
    try {
      await gitAsync(directory, ["merge-base", "--is-ancestor", oldArtifact, head])
      await gitAsync(directory, ["merge-base", "--is-ancestor", artifact, head])
      return true
    } catch {
      return false
    }
  }
  async adoptionArtifactScopeViolations(attempt: AttemptRow, artifact: string, branch: string) {
    const directory = this.store.planWorkspaceDirectory(attempt.plan_id)
    // Worker scope belongs to its patch. The owner reviews the integrated branch
    // separately, and fresh checks qualify that exact descendant.
    const reviewed = await this.reviewedAdoptionBaseline(
      branch,
      attempt.base_commit,
      artifact,
      attempt.plan_id,
    )
    const base = await reviewedScopeBase(directory, attempt.base_commit, artifact, reviewed)
    const paths = (
      await gitAsync(directory, ["diff", "--name-only", "--no-renames", "-z", base, artifact])
    )
      .split("\0")
      .filter(Boolean)
    return protectedPaths(paths, this.store.effectiveScope(attempt.task_id))
  }
  adoptionWorkerIdle(attempt: AttemptRow, worker: HostSession): boolean {
    return (
      worker.busy === false &&
      worker.pendingInput !== true &&
      !worker.observationUnstable &&
      (worker.pendingPermissions ?? 0) === 0 &&
      (worker.pendingForms ?? 0) === 0 &&
      Boolean(worker.outcome) &&
      ["completed", "interrupted"].includes(worker.turn?.state ?? "unknown") &&
      !this.backgroundBlockReason(worker)
    )
  }
  private planWorkspaceDirectory(planID?: string): string {
    return planID ? this.store.planWorkspaceDirectory(planID) : this.directory
  }
  private assertNoConflictingAdoptionReservation(planID: string, taskID: string): void {
    if (this.conflictingActiveAttempt(taskID))
      throw new Error("A conflicting worker prevents descendant adoption")
    const scopes = this.store.effectiveReservationScope(taskID)
    const workspaceKey = this.store.planWorkspaceKey(planID)
    const conflictingAdoption = this.store.activeAdoptions().some((adoption) =>
      schedulingConflict(
        {
          shared: false,
          scopes,
          workspaceKey,
          prTargetID: this.store.prTargetID(taskID),
        },
        {
          shared: false,
          scopes: this.store.effectiveReservationScope(adoption.task_id),
          workspaceKey: this.store.planWorkspaceKey(adoption.plan_id),
          prTargetID: this.store.prTargetID(adoption.task_id),
        },
      ),
    )
    if (conflictingAdoption)
      throw new Error("An active descendant reservation conflicts with this task scope")
  }
  async prepareAdoption(
    plan: PlanRow,
    command: PlanCommand,
    caller: string,
    ownerSession: HostSession | null | undefined,
  ): Promise<AdoptionSeed> {
    if (
      !command.taskID ||
      !command.attemptID ||
      !command.artifact ||
      !command.descendantCommit ||
      !command.targetBranch ||
      !command.reason
    )
      throw new Error(
        "Descendant adoption requires taskID, attemptID, exact old artifact, descendantCommit, targetBranch and reason",
      )
    if (!this.validArchitect(ownerSession))
      throw new Error("Descendant adoption requires the current same-project Architect owner")
    if (plan.state !== "blocked")
      throw new Error("Descendant adoption is only available for a blocked, non-finalized plan")
    if (this.store.activeAdoptions(plan.id).length)
      throw new Error("A descendant adoption is already pending for this plan")
    if (
      this.store.effects(plan.id).some((effect) => ["intended", "uncertain"].includes(effect.state))
    )
      throw new Error("Uncertain effects must be resolved before descendant adoption")

    const input = PlanInput.parse(JSON.parse(plan.body))
    const directory = this.core.planWorkspaceDirectory(plan.body)
    const node = this.store.nodes(plan.id).find((item) => item.task_id === command.taskID)
    const task = this.store.repository.get(command.taskID)
    const attempts = this.store
      .attempts(plan.id)
      .filter((attempt) => attempt.task_id === command.taskID)
    const latest = attempts.at(-1)
    if (!node || !task || !latest || latest.id !== command.attemptID)
      throw new Error("Descendant adoption must name the exact latest task attempt")
    requireTaskResult(this.store, latest)
    if (
      task.revision !== 1 ||
      task.revision !== input.nodes.find((entry) => entry.taskID === task.id)?.revision
    )
      throw new Error("Task revision changed since plan admission")
    if (
      !["ready", "failed", "accepted"].includes(node.state) ||
      (node.state === "accepted" && latest.state !== "accepted") ||
      (node.state !== "accepted" && latest.state !== "failed")
    )
      throw new Error("Adoption requires the latest failed attempt or its accepted task result")
    if (
      !latest.artifact ||
      node.artifact !== latest.artifact ||
      command.artifact !== latest.artifact
    )
      throw new Error("Old artifact does not match the exact latest attempt and task result")
    if (
      planWorkNodes(this.store, plan.id).some(
        (candidate) =>
          candidate.task_id !== command.taskID &&
          !(settledPlanWorkStates as readonly string[]).includes(candidate.state),
      )
    )
      throw new Error("All other plan tasks must be accepted before adopting a descendant")

    this.assertNoConflictingAdoptionReservation(plan.id, command.taskID)

    const worker = await this.host.session(latest.session_id, { messages: true })
    if (
      !worker ||
      worker.id !== latest.session_id ||
      worker.projectID !== this.projectID ||
      worker.directory !== latest.workspace ||
      !matchesAttemptWorkerAgent(worker.agent, latest.policy) ||
      worker.archived ||
      worker.metadata?.lazersAttemptID !== latest.id
    )
      throw new Error("Latest worker session is not the owned attempt")
    if (!this.adoptionWorkerIdle(latest, worker))
      throw new Error("Latest worker activity or control state is not conclusively idle")

    const candidate = await observeAdoptionCandidate({
      directory: command.candidateWorkspace ?? directory,
      projectDirectory: this.directory,
      planWorkspace: directory,
      attemptWorkspace: latest.workspace,
      targetBranch: command.targetBranch,
      descendantCommit: command.descendantCommit,
      ...(command.candidateWorkspace !== undefined
        ? { nativeWorktrees: await this.host.worktrees() }
        : {}),
    })
    const branch = candidate.branch
    const head = candidate.commit
    const oldArtifact = await gitAsync(candidate.directory, [
      "rev-parse",
      `${command.artifact}^{commit}`,
    ])
    const descendantCommit = await gitAsync(candidate.directory, [
      "rev-parse",
      `${command.descendantCommit}^{commit}`,
    ])
    if (oldArtifact !== command.artifact || descendantCommit !== command.descendantCommit)
      throw new Error("Adoption artifacts must be exact full commit identities")
    if (oldArtifact === descendantCommit)
      throw new Error("Reviewed candidate must be a strict descendant of the old artifact")
    await gitAsync(candidate.directory, [
      "merge-base",
      "--is-ancestor",
      oldArtifact,
      descendantCommit,
    ])
    const reviewedBaseline = await this.reviewedAdoptionBaseline(
      branch,
      oldArtifact,
      descendantCommit,
      plan.id,
    )
    const violations = await this.adoptionArtifactScopeViolations(latest, oldArtifact, branch)
    if (violations.length)
      throw new Error(
        `Worker artifact contains changes outside the task's authorized scope: ${violations.slice(0, 20).join(", ")}`,
      )
    const candidateTree = candidate.tree
    const candidateIndex = candidate.index
    const branches = remainingIntegrationOrder(
      input.integrationOrder,
      planWorkNodes(this.store, plan.id),
    ).map((taskID) => {
      if (taskID === command.taskID) return descendantCommit
      const other = this.store.nodes(plan.id).find((candidate) => candidate.task_id === taskID)
      if (!other?.artifact || !["accepted", "incorporated"].includes(other.state))
        throw new Error("Combined adoption requires every other task's accepted artifact")
      return other.artifact
    })
    const combinedArtifact = await combineArtifacts(candidate.directory, input.baseCommit, branches)
    const seed = {
      taskID: task.id,
      taskRevision: task.revision,
      attemptID: latest.id,
      nodeState: node.state,
      attemptState: latest.state,
      oldArtifact,
      descendantCommit,
      targetBranch: branch,
      landingHead: head,
      reviewedBaseline,
      candidateTree,
      ...(command.candidateWorkspace !== undefined ? { candidateIndex } : {}),
      ...(command.candidateWorkspace !== undefined
        ? { candidateWorkspace: candidate.directory }
        : {}),
      combinedArtifact,
      reason: command.reason,
    }
    const environmentIdentity = verificationEnvironmentIdentity()
    return {
      ...seed,
      environmentIdentity,
      inputFingerprint: this.adoptionInputFingerprint({
        plan,
        originalPlanVersion: plan.version,
        ...seed,
        environmentIdentity,
      }),
    }
  }
}

type AdoptionFingerprintInput = {
  plan: PlanRow
  originalPlanVersion: number
  taskID: string
  taskRevision: number
  attemptID: string
  nodeState: string
  attemptState: string
  oldArtifact: string
  descendantCommit: string
  targetBranch: string
  landingHead: string
  reviewedBaseline: string
  candidateTree: string
  candidateIndex?: string
  candidateWorkspace?: string
  combinedArtifact: string
  reason: string
  environmentIdentity: string
}

function adoptionInputFingerprint(
  store: RunnerStore,
  projectID: string,
  input: AdoptionFingerprintInput,
  version: "v1" | "v2",
) {
  const task = store.repository.get(input.taskID)
  if (!task) throw new Error("Adoption task is missing")
  const base = {
    projectID,
    planID: input.plan.id,
    planRevision: input.plan.revision,
    planVersion: input.originalPlanVersion,
    taskID: input.taskID,
    taskRevision: input.taskRevision,
    taskProposal: task.proposal,
    attemptID: input.attemptID,
    nodeState: input.nodeState,
    attemptState: input.attemptState,
    targetBranch: input.targetBranch,
    candidateTree: input.candidateTree,
    effectiveWriteScope: store.effectiveWriteScope(input.taskID),
    reason: input.reason,
    environmentIdentity: input.environmentIdentity,
  }
  if (version === "v1")
    return fingerprint({
      ...base,
      planBody: input.plan.body,
      oldArtifact: input.oldArtifact,
      descendantCommit: input.descendantCommit,
      landingHead: input.landingHead,
      reviewedBaseline: input.reviewedBaseline,
      combinedArtifact: input.combinedArtifact,
    })
  const ref = (sha: string) => store.treeRef(sha)
  if (input.candidateWorkspace && !input.candidateIndex)
    throw new Error("Bound candidate adoption is missing its index tree")
  return `${FINGERPRINT_V2_PREFIX}${fingerprint({
    ...base,
    planBody: store.planBodyIdentity(input.plan.body),
    oldArtifact: ref(input.oldArtifact),
    descendantCommit: ref(input.descendantCommit),
    landingHead: ref(input.landingHead),
    reviewedBaseline: input.reviewedBaseline ? ref(input.reviewedBaseline) : "",
    combinedArtifact: ref(input.combinedArtifact),
    ...(input.candidateWorkspace
      ? {
          candidateWorkspace: input.candidateWorkspace,
          candidateTree: ref(input.candidateTree),
          candidateIndex: ref(input.candidateIndex!),
        }
      : {}),
  })}`
}
