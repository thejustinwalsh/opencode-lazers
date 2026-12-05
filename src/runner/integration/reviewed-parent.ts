import type { Database } from "bun:sqlite"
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
import { containedTargetHead, resolveLocalTargetHead } from "./target-ref.ts"
import { readPrDeliveryIn } from "../pr-delivery/store.ts"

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

export function landedParentCommitIn(
  db: Database,
  project: string,
  parent: CodeReviewIntegrationTarget,
  child: CodeReviewIntegrationTarget,
): string | undefined {
  if (
    !parent.repository ||
    child.repository !== parent.repository ||
    child.projectID !== parent.projectID
  )
    return
  const upstream = readPrDeliveryIn(db, project, parent.id)
  if (upstream?.state !== "merged" || !upstream.currentMergeCommit) return
  const downstream = readPrDeliveryIn(db, project, child.id)
  if (
    downstream?.expectedBaseBranch !== child.baseBranch ||
    downstream.currentBaseBranch !== child.baseBranch
  )
    return
  return upstream.currentMergeCommit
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
    !parent.repository ||
    parent.landingTaskID !== input.parentID ||
    parent.repository !== child.repository ||
    parent.projectID !== child.projectID
  ) {
    return {
      status: "waiting",
      reason: "Enroll the parent and child landing tasks in the same GitHub repository.",
    }
  }
  const retargeted = child.baseBranch !== parent.branch
  const rows = projectTaskPrerequisiteIntegrationRows(input.store, input.prerequisites)
  let baseline: string
  try {
    if (retargeted) {
      const merge = input.store.read((db) =>
        landedParentCommitIn(db, input.store.repository.projectDirectory, parent, child),
      )
      if (!merge)
        return {
          status: "waiting",
          reason:
            "Verify the parent's GitHub landing and reconcile the child's current PR base before dispatch.",
        }
      const childHead = await containedTargetHead(input.directory, child)
      baseline = input.candidateBaseline ?? childHead
      if (
        !(await isAncestorAsync(input.directory, merge, baseline)) ||
        !(await isAncestorAsync(input.directory, childHead, baseline))
      )
        return {
          status: "waiting",
          reason:
            "Update the child checkout with the landed parent and recheck its base before dispatch.",
        }
    } else {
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
      const reviewed = receipt.auditorFinalCommit
      baseline = input.candidateBaseline ?? reviewed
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
    }
  } catch {
    return {
      status: "waiting",
      reason: "Restore the planned branches and the locally reviewed commit before dispatch.",
    }
  }
  for (const taskID of input.prerequisites) {
    const row = rows.find((row) => row.task_id === taskID)
    if (retargeted && taskID === input.parentID) continue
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
