import type { CodeReviewIntegrationTarget } from "../../code-review/integrations/contract.ts"
import { CodeReviewIntegrationTargetStore } from "../../code-review/integrations/target-store.ts"
import { gitAsync } from "../artifacts.ts"
import {
  evaluateTaskPrerequisiteIntegration,
  type ArtifactEvidenceLookup,
  type IntegrationDecision,
} from "../prerequisite-proof.ts"
import type { RunnerStore } from "../store.ts"
import { projectTaskPrerequisiteIntegrationRows } from "./task-prerequisite-rows.ts"
import { isAncestorAsync, isObjectID } from "./git.ts"
import { resolveLocalTargetHead } from "./target-ref.ts"

export function validStackTargets(
  parentID: string,
  parent: CodeReviewIntegrationTarget,
  child: CodeReviewIntegrationTarget,
): boolean {
  return (
    !!parent.repository &&
    parent.landingTaskID === parentID &&
    parent.projectID === child.projectID &&
    child.repository === parent.repository &&
    child.baseBranch === parent.branch
  )
}

export async function reviewedParentBaseline(input: {
  store: RunnerStore
  directory: string
  projectID: string
  planID: string
  childID: string
  parentID: string
  prerequisites: string[]
  candidateBaseline?: string
  evidence: ArtifactEvidenceLookup
  externalParent?: boolean
}): Promise<IntegrationDecision | undefined> {
  const targets = new CodeReviewIntegrationTargetStore(input.store.repository)
  const child = targets.targetForTask(input.childID)?.target
  const parent = targets.targetForTask(input.parentID)?.target
  if (!input.externalParent && !parent?.repository && !child?.repository) return undefined
  if (
    !parent ||
    !child ||
    parent.projectID !== input.projectID ||
    !validStackTargets(input.parentID, parent, child)
  ) {
    return {
      status: "waiting",
      reason: !parent?.repository
        ? "Enroll the parent PR target and bind the child to its head branch in the same repository."
        : "Bind the child PR to its immediate parent's branch in the same repository.",
    }
  }
  const rows = projectTaskPrerequisiteIntegrationRows(input.store, input.prerequisites)
  const parentRow = rows.find((row) => row.task_id === input.parentID)
  let receipt: {
    integrationReviewID?: string
    targetID?: string
    auditorFinalCommit?: string
  } | null
  try {
    receipt = JSON.parse(parentRow?.integration_payload ?? "null")
  } catch {
    return {
      status: "waiting",
      reason: "The parent integration record is unreadable. Reconcile its local landing.",
    }
  }
  if (
    !receipt?.integrationReviewID ||
    receipt.targetID !== parent.id ||
    !isObjectID(receipt.auditorFinalCommit)
  ) {
    return {
      status: "waiting",
      reason: "The Architect must accept the parent's reviewed commit on its PR branch.",
    }
  }
  const reviewed: string = receipt.auditorFinalCommit
  const baseline = input.candidateBaseline ?? reviewed
  try {
    const [head, childHead] = await Promise.all([
      resolveLocalTargetHead(input.directory, parent.branch),
      resolveLocalTargetHead(input.directory, child.branch),
    ])
    if (!(await isAncestorAsync(input.directory, childHead, baseline)))
      return {
        status: "waiting",
        reason:
          "Reconcile existing child branch work with the reviewed parent before starting this worker.",
      }
    if (
      !(await isAncestorAsync(input.directory, reviewed, head)) ||
      (baseline !== reviewed && !(await isAncestorAsync(input.directory, reviewed, baseline)))
    ) {
      return {
        status: "waiting",
        reason:
          "Reconcile the parent branch or retained worker baseline with the accepted parent commit.",
      }
    }
  } catch {
    return {
      status: "waiting",
      reason: "Restore the planned branches and the locally reviewed commit before dispatch.",
    }
  }
  for (const taskID of input.prerequisites) {
    const row = rows.find((row) => row.task_id === taskID)
    const target = taskID === input.parentID ? parent : targets.targetForTask(taskID)?.target
    if (!row || (target?.repository && target.repository !== parent.repository))
      return {
        status: "waiting",
        reason: "Reconcile the prerequisite's accepted source with the planned PR repository.",
      }
    const branch = target?.branch ?? (await gitAsync(input.directory, ["branch", "--show-current"]))
    const result = await evaluateTaskPrerequisiteIntegration(
      input.directory,
      branch,
      [taskID],
      [row],
      gitAsync,
      baseline,
      input.evidence,
      target?.id,
      input.store.repository.projectDirectory,
    )
    if (result.status !== "ready") return result
  }
  return { status: "ready", baseline }
}
