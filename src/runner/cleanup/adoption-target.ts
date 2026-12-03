import { CodeReviewIntegrationTargetStore } from "../../code-review/integrations/target-store.ts"
import { planIs } from "../identity-read.ts"
import { containmentReason, headContained } from "../integration-proof.ts"
import { containedTargetHead, resolveLocalTargetHead } from "../integration/target-ref.ts"
import type { TaskRuntime } from "../runtime.ts"
import { errorText, isCommitID, isRecord } from "../runtime-helpers.ts"

type AdoptionTargetRuntime = Pick<TaskRuntime, "projectID"> & {
  store: Pick<TaskRuntime["store"], "read" | "planGitDirectory" | "repository">
}

/** Bind a held adoption's post-landing worktree proof to its recorded target and current head. */
export async function assertHeldAdoptionHeadContained(
  runtime: AdoptionTargetRuntime,
  planID: string,
  workspace: string,
  head: string,
) {
  const row = runtime.store.read((db) =>
    db
      .query<{ payload: string }, [string]>(
        `SELECT payload FROM runner_transitions
         WHERE ${planIs(db, "runner_transitions")} AND task_id IS NULL AND event='INTEGRATION_RECORDED'
         ORDER BY id DESC LIMIT 1`,
      )
      .get(planID),
  )
  if (!row)
    throw new Error("Held adoption cleanup has no plan landing receipt; preserve the worktree")

  let landing: unknown
  try {
    landing = JSON.parse(row.payload)
  } catch (error) {
    throw new Error(
      `Held adoption cleanup has a malformed plan landing receipt; preserve it (${errorText(error)})`,
      { cause: error },
    )
  }
  if (
    !isRecord(landing) ||
    typeof landing.branch !== "string" ||
    !landing.branch ||
    !isCommitID(landing.head)
  )
    throw new Error("Held adoption cleanup has an incomplete plan landing receipt; preserve it")

  const directory = runtime.store.planGitDirectory(planID)
  let currentTargetHead: string
  try {
    if (Object.prototype.hasOwnProperty.call(landing, "targetID")) {
      if (typeof landing.targetID !== "string" || !landing.targetID)
        throw new Error("Held adoption landing target identity is malformed")
      const target = new CodeReviewIntegrationTargetStore(runtime.store.repository).target(
        landing.targetID,
      )
      if (
        !target ||
        target.target.projectID !== runtime.projectID ||
        target.target.branch !== landing.branch
      )
        throw new Error("Held adoption landing target is unavailable or foreign")
      currentTargetHead = await containedTargetHead(directory, target.target)
    } else {
      currentTargetHead = await resolveLocalTargetHead(directory, landing.branch)
    }
  } catch (error) {
    throw new Error(
      `Held adoption current target ${landing.branch} is unavailable or unprovable; preserve ${workspace} (${errorText(error)})`,
      { cause: error },
    )
  }

  const containment = await headContained(directory, head, currentTargetHead)
  if (containment.status !== "contained")
    throw new Error(
      `Owned worktree has unmerged commits; preserve ${workspace} against current target branch ${landing.branch} (${containmentReason(containment, "Its head", `branch ${landing.branch}`)})`,
    )
}
