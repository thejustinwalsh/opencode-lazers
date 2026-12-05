import { scopePatternsConflict } from "./artifacts.ts"
import { comparePriority } from "./priority.ts"

export type SchedulingReservation = {
  shared: boolean
  scopes: string[]
  taskID?: string
  attemptID?: string
  workspaceKey?: string
  prTargetID?: string
}

export type SchedulingCandidate = {
  taskID: string
  scopes: string[]
  workspaceKey?: string
  prTargetID?: string
}

export type SchedulingCandidateHold = {
  reason: string
  reservationTaskIDs: string[]
}

export type SchedulingSelection = {
  selectedTaskIDs: string[]
  holds: Map<string, SchedulingCandidateHold>
}

/** Waiting attempts follow live plan priority, then start time and stable attempt ID. */
export type AttemptOrder = {
  attemptID: string
  startedAt: number
  priority?: number
  admitted?: boolean
}

/**
 * An attempt that is still preparing and has no admitted prompt does not hold its reservation
 * against a higher-ranked existing attempt: that one is admitted first and the other waits
 * for it. Running, verifying or prompted writers always hold. The runtime admission check and the
 * read-only Tasks projection share this rule, so two queued overlapping attempts (for example two
 * retained repairs) are ordered instead of each reporting the other as its blocker.
 */
export function unsentAttemptYields(other: AttemptOrder, attempt: AttemptOrder): boolean {
  if (attempt.admitted) return true
  const priority = comparePriority(other.priority, attempt.priority)
  if (priority !== 0) return priority > 0
  return (
    other.startedAt > attempt.startedAt ||
    (other.startedAt === attempt.startedAt && other.attemptID > attempt.attemptID)
  )
}

/** Shared checkouts serialize locally; enrolled targets serialize globally. */
export function schedulingConflict(
  candidate: Pick<SchedulingCandidate, "scopes" | "workspaceKey" | "prTargetID"> & {
    shared: boolean
  },
  reservation: SchedulingReservation,
): boolean {
  const sameHome = candidate.workspaceKey === reservation.workspaceKey
  if (sameHome && candidate.shared && reservation.shared) return true
  if (candidate.prTargetID && reservation.prTargetID)
    return candidate.prTargetID === reservation.prTargetID
  if (sameHome && (candidate.shared || reservation.shared)) {
    const isolated = candidate.shared ? reservation : candidate
    return !isolated.prTargetID
  }
  if (candidate.workspaceKey !== reservation.workspaceKey) return false
  return scopePatternsConflict(reservation.scopes, candidate.scopes)
}

/** The runtime and the read-only Tasks projection share this exact resource/order rule. */
export function selectSchedulingCandidates(
  workspaceMode: "shared" | "isolated",
  candidates: readonly SchedulingCandidate[],
  initialReservations: readonly SchedulingReservation[],
): SchedulingSelection {
  const reservations = [...initialReservations]
  const selectedTaskIDs: string[] = []
  const holds = new Map<string, SchedulingCandidateHold>()
  const selectedSharedByWorkspace = new Map<string | undefined, string>()

  if (workspaceMode === "shared") {
    for (const candidate of candidates) {
      const conflicts = reservations.filter((reservation) =>
        schedulingConflict({ ...candidate, shared: true }, reservation),
      )
      if (conflicts.length) {
        const reservationTaskIDs = conflicts.flatMap((reservation) =>
          reservation.taskID ? [reservation.taskID] : [],
        )
        holds.set(candidate.taskID, {
          reason: "The shared checkout is reserved by active work.",
          reservationTaskIDs,
        })
        continue
      }
      const selectedTaskID = selectedSharedByWorkspace.get(candidate.workspaceKey)
      if (!selectedTaskID) {
        selectedTaskIDs.push(candidate.taskID)
        selectedSharedByWorkspace.set(candidate.workspaceKey, candidate.taskID)
        reservations.push({
          shared: true,
          scopes: candidate.scopes,
          taskID: candidate.taskID,
          workspaceKey: candidate.workspaceKey,
          prTargetID: candidate.prTargetID,
        })
      } else {
        holds.set(candidate.taskID, {
          reason: "Shared checkouts dispatch one task at a time.",
          reservationTaskIDs: [selectedTaskID],
        })
      }
    }
    return { selectedTaskIDs, holds }
  }

  for (const candidate of candidates) {
    const conflicts = reservations.filter((reservation) =>
      schedulingConflict({ ...candidate, shared: false }, reservation),
    )
    if (conflicts.length) {
      holds.set(candidate.taskID, {
        reason:
          candidate.prTargetID &&
          conflicts.every((entry) => entry.prTargetID === candidate.prTargetID)
            ? "Another task reserves this PR target."
            : "A conflicting write scope is reserved.",
        reservationTaskIDs: conflicts.flatMap((reservation) =>
          reservation.taskID ? [reservation.taskID] : [],
        ),
      })
      continue
    }
    selectedTaskIDs.push(candidate.taskID)
    reservations.push({
      shared: false,
      scopes: candidate.scopes,
      taskID: candidate.taskID,
      workspaceKey: candidate.workspaceKey,
      prTargetID: candidate.prTargetID,
    })
  }
  return { selectedTaskIDs, holds }
}
