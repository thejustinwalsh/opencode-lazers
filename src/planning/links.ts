import { decodeProjectID, encodeProjectID } from "../tasks/links.ts"

const PLAN_LINK_PREFIX = ".lazers/plans/"

/** `[Full plan](.lazers/plans/<hex(projectID)>/<planningID>)`, distinct per plan and project. */
export function planMarkdownLink(planningID: string, projectID: string): string {
  return `[Full plan](${PLAN_LINK_PREFIX}${encodeProjectID(projectID)}/${planningID})`
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export type ParsedPlanLink = { planningID: string; projectID: string }

export function parsePlanLink(href: string): ParsedPlanLink | undefined {
  if (!href.startsWith(PLAN_LINK_PREFIX)) return undefined
  const parts = href.slice(PLAN_LINK_PREFIX.length).split("/")
  if (parts.length !== 2) return undefined
  const projectID = decodeProjectID(parts[0]!)
  if (!projectID || !UUID.test(parts[1]!)) return undefined
  return { planningID: parts[1]!, projectID }
}

export type PlanLinkDetail =
  | { status: "found"; planningID: string; projectKey: string; projectDirectory: string }
  | { status: "not_found" }
