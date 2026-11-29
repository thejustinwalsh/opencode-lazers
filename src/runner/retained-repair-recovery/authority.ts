import type { HostSession } from "../host.ts"

type RetainedRepairOwnerSession = Pick<HostSession, "id" | "agent" | "projectID" | "archived">

/** The current live Architect, not the repair's historical author, authorizes recovery. */
export function currentRetainedRepairAuthorityMatches(input: {
  callerID: string
  planOwnerID: string
  ownerSession: RetainedRepairOwnerSession | null | undefined
  projectID: string
}): boolean {
  return (
    input.callerID === input.planOwnerID &&
    input.ownerSession?.id === input.callerID &&
    input.ownerSession.agent === "architect" &&
    input.ownerSession.projectID === input.projectID &&
    !input.ownerSession.archived
  )
}
