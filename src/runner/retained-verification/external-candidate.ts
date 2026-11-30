import { classifyChanges } from "../scope.ts"
import { commitIsAncestor, gitAsync } from "../artifacts.ts"
import type { RunnerStore, PlanRow, AttemptRow } from "../store.ts"
import type { RetainedVerification } from "./schema.ts"
import { activeRetainedVerifications } from "./store.ts"

type ExternalBinding = NonNullable<RetainedVerification["external"]>

async function externalCandidateChanges(attempt: AttemptRow, artifact: string) {
  const fields = (
    await gitAsync(attempt.workspace, [
      "diff",
      "--name-status",
      "--no-renames",
      "-z",
      attempt.base_commit,
      artifact,
    ])
  ).split("\0")
  const statuses = { A: "added", M: "modified", D: "deleted", T: "modified" } as const
  const changes: ExternalBinding["changes"] = []
  for (let index = 0; index < fields.length - 1; index += 2) {
    const status = statuses[fields[index] as keyof typeof statuses]
    const path = fields[index + 1]
    if (!path || !status) throw new Error("External candidate has an unsupported Git change status")
    changes.push({ path, status })
  }
  return changes
}

/** Commit objects, not a source checkout's mutable HEAD, establish external lineage. */
export async function prepareExternalRetainedCandidate(
  store: RunnerStore,
  plan: PlanRow,
  attempt: AttemptRow,
  previousArtifact: string,
  artifact: string,
): Promise<ExternalBinding> {
  if (
    previousArtifact === artifact ||
    !(await commitIsAncestor(attempt.workspace, previousArtifact, artifact))
  )
    throw new Error("External candidate must strictly descend from the latest failed artifact")
  const changes = await externalCandidateChanges(attempt, artifact)
  const violations = classifyChanges(changes, store.effectiveScope(attempt.task_id)).filter(
    (change) => change.class === "protected" || change.class === "divergence",
  )
  if (violations.length)
    throw new Error(
      `External retained candidate changes protected or out-of-scope paths: ${violations
        .slice(0, 20)
        .map((change) => change.path)
        .join(", ")}`,
    )
  const pause = store.effectiveDispatchPause(plan.id)
  if (!pause) throw new Error("External retained verification dispatch pause changed")
  const binding = { previousArtifact, pause, changes }
  if (!externalRetainedCandidateCurrent(store, plan, attempt, binding))
    throw new Error("External retained candidate binding changed during preparation")
  return binding
}

function externalCandidateUncontested(
  store: RunnerStore,
  plan: PlanRow,
  taskID: string,
  operationID?: string,
) {
  if (store.activeProjectAttempts().some((other) => other.task_id === taskID)) return false
  if (
    store.activeAdoptions().some((other) => other.plan_id === plan.id || other.task_id === taskID)
  )
    return false
  return !store
    .atomic((db) => activeRetainedVerifications(db, store.repository.projectDirectory))
    .some(
      (other) => other.id !== operationID && (other.planID === plan.id || other.taskID === taskID),
    )
}

/** Live authority for the explicit external branch of the existing retained call. */
export function externalRetainedCandidateCurrent(
  store: RunnerStore,
  plan: PlanRow,
  attempt: AttemptRow,
  binding: ExternalBinding,
  operationID?: string,
): boolean {
  const node = store.nodes(plan.id).find((item) => item.task_id === attempt.task_id)
  const pause = store.effectiveDispatchPause(plan.id)
  return Boolean(
    plan.state === "running" &&
    pause &&
    JSON.stringify(pause) === JSON.stringify(binding.pause) &&
    attempt.state === "failed" &&
    attempt.artifact === binding.previousArtifact &&
    node?.state === "ready" &&
    (node.artifact === null || node.artifact === binding.previousArtifact) &&
    !classifyChanges(binding.changes, store.effectiveScope(attempt.task_id)).some(
      (change) => change.class === "protected" || change.class === "divergence",
    ) &&
    externalCandidateUncontested(store, plan, attempt.task_id, operationID),
  )
}
