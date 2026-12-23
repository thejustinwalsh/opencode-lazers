import { TaskReferenceSchema } from "../task.ts"
import { parseLegacyReviewRoute, parseTaskReviewRoute } from "./review-links.ts"
import type { TaskReviewLink } from "./review-links.ts"

const taskLinkPrefix = ".lazers/tasks/"
const legacyReviewPrefix = ".lazers/review/"

const projectIDIsValid = (projectID: string) =>
  projectID.length >= 1 &&
  projectID.length <= 200 &&
  /\S/.test(projectID) &&
  // oxlint-disable-next-line no-control-regex -- Reject controls in encoded project identities.
  !/[\u0000-\u001f\u007f-\u009f]/u.test(projectID)

export function encodeProjectID(projectID: string): string {
  return Array.from(new TextEncoder().encode(projectID), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("")
}

export function decodeProjectID(value: string): string | undefined {
  if (!/^(?:[0-9a-f]{2})+$/u.test(value)) return undefined
  try {
    const bytes = Uint8Array.from(value.match(/.{2}/gu)!, (byte) => Number.parseInt(byte, 16))
    const projectID = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    return projectIDIsValid(projectID) && encodeProjectID(projectID) === value
      ? projectID
      : undefined
  } catch {
    return undefined
  }
}

export type TaskLinkReview = TaskReviewLink

export type ParsedTaskLink = {
  reference: string
  projectID: string
  review?: TaskLinkReview
}

export function taskMarkdownLink(reference: string, projectID: string): string {
  const parsedReference = TaskReferenceSchema.parse(reference)
  if (!projectIDIsValid(projectID)) throw new Error("Invalid task-link project identity")
  return `[${parsedReference}](${taskLinkPrefix}${encodeProjectID(projectID)}/${parsedReference})`
}

export function parseTaskLink(href: string): ParsedTaskLink | undefined {
  const prefix = href.startsWith(taskLinkPrefix)
    ? taskLinkPrefix
    : href.startsWith(legacyReviewPrefix)
      ? legacyReviewPrefix
      : undefined
  if (!prefix) return undefined
  const [route, query, extra] = href.slice(prefix.length).split("?")
  if (extra !== undefined) return undefined
  const parts = route!.split("/")
  if (parts.length !== 2) return undefined
  const [encodedProjectID, reference] = parts
  const projectID = decodeProjectID(encodedProjectID!)
  if (!projectID || !TaskReferenceSchema.safeParse(reference).success) return undefined
  const parsed: ParsedTaskLink = { reference: reference!, projectID }
  if (query !== undefined) {
    const review =
      prefix === taskLinkPrefix ? parseTaskReviewRoute(query) : parseLegacyReviewRoute(query)
    if (!review) return undefined
    parsed.review = review
  } else if (prefix === legacyReviewPrefix) {
    return undefined
  }
  return parsed
}
