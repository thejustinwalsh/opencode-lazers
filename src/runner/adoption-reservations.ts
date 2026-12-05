import type { Database } from "bun:sqlite"
import { schedulingConflict } from "./scheduling-selection.ts"
import { physicalWorkspaceKey, planWorkspaceKey } from "./plan-workspace/binding.ts"
import { PlanInput } from "./schema.ts"

const RESERVATION_PAGE_SIZE = 128

type ActiveAdoptionReservation = { plan_id: string; task_id: string }

type ReservationInput = {
  db: Database
  projectDirectory: string
  taskID: string
  workspaceKey: string
  writeScope: string[]
  activeAdoptions: readonly ActiveAdoptionReservation[]
  reservationScope(taskID: string): string[]
  prTargetID(taskID: string): string | undefined
  workspaceKeyForPlan(planID: string): string
}

function workspaceKeyFromBody(body: string, projectDirectory: string): string {
  try {
    const parsed = PlanInput.safeParse(JSON.parse(body))
    return planWorkspaceKey(parsed.success ? parsed.data.home : undefined, projectDirectory)
  } catch {
    return planWorkspaceKey(undefined, projectDirectory)
  }
}

function conflictsWithAttempt(
  input: ReservationInput,
  attempt: { body: string; task_id: string; workspace: string },
): boolean {
  const workspaceKey = workspaceKeyFromBody(attempt.body, input.projectDirectory)
  return schedulingConflict(
    {
      shared: false,
      scopes: input.writeScope,
      workspaceKey: input.workspaceKey,
      prTargetID: input.prTargetID(input.taskID),
    },
    {
      shared: physicalWorkspaceKey(attempt.workspace) === workspaceKey,
      scopes: input.reservationScope(attempt.task_id),
      workspaceKey,
      prTargetID: input.prTargetID(attempt.task_id),
    },
  )
}

function hasConflictingAttempt(input: ReservationInput): boolean {
  let cursor = 0
  for (;;) {
    const page = input.db
      .query<
        {
          rowid: number
          task_id: string
          workspace: string
          body: string
        },
        [string, number, number]
      >(
        `SELECT a.rowid,a.task_id,a.workspace,p.body
         FROM runner_attempts a JOIN runner_plans p ON p.id=a.plan_id
         WHERE p.project_directory=? AND a.state IN ('preparing','running','verifying')
           AND a.rowid>?
         ORDER BY a.rowid LIMIT ?`,
      )
      .all(input.projectDirectory, cursor, RESERVATION_PAGE_SIZE)
    if (page.some((attempt) => conflictsWithAttempt(input, attempt))) return true
    if (page.length < RESERVATION_PAGE_SIZE) return false
    cursor = page.at(-1)!.rowid
  }
}

function hasConflictingAdoption(input: ReservationInput): boolean {
  return input.activeAdoptions.some((adoption) => {
    const workspaceKey = input.workspaceKeyForPlan(adoption.plan_id)
    return schedulingConflict(
      {
        shared: false,
        scopes: input.writeScope,
        workspaceKey: input.workspaceKey,
        prTargetID: input.prTargetID(input.taskID),
      },
      {
        shared: false,
        scopes: input.reservationScope(adoption.task_id),
        workspaceKey,
        prTargetID: input.prTargetID(adoption.task_id),
      },
    )
  })
}

/** Reject overlapping descendant checks while preserving independent plan-home reservations. */
export function assertAdoptionReservationAvailable(input: ReservationInput): void {
  if (hasConflictingAttempt(input))
    throw new Error("A conflicting worker prevents descendant adoption")
  if (hasConflictingAdoption(input))
    throw new Error("An active descendant reservation conflicts with this task scope")
}
