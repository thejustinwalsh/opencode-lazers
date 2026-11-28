import { CodeReviewSourceIdentitySchema } from "../contract.ts"
import type { CodeReviewSourceIdentity } from "../contract.ts"
import { z } from "zod"
import { CodeReviewRangeSchema, CodeReviewReferenceSchema } from "./contract.ts"
import type { CodeReviewRange, CodeReviewReference } from "./contract.ts"
import { TaskReferenceSchema } from "../../task.ts"
import { decodeProjectID, encodeProjectID, parseTaskLink } from "../../tasks/links.ts"

const prefix = ".lazers/tasks/"
const reviewQuery = /^[?&]review=([0-9a-f-]{36})&comparison=([0-9a-f]{64})$/

export type ParsedCodeReviewLink = {
  projectID: string
  taskReference: string
  threadID: string
  comparisonID: string
}

/** Issue a typed review route beneath the existing task-link handler's owned path. */
export function makeCodeReviewReference(input: {
  threadID: string
  source: CodeReviewSourceIdentity
  range: CodeReviewRange
  taskReference: string
  label?: string
}): CodeReviewReference {
  const source = CodeReviewSourceIdentitySchema.parse(input.source)
  const range = CodeReviewRangeSchema.parse(input.range)
  const taskReference = TaskReferenceSchema.parse(input.taskReference)
  const href = `${prefix}${encodeProjectID(source.projectID)}/${taskReference}?review=${input.threadID}&comparison=${source.comparisonID}`
  return CodeReviewReferenceSchema.parse({
    kind: "code-review",
    threadID: input.threadID,
    comparisonID: source.comparisonID,
    source,
    range,
    taskReference,
    href,
    label: input.label ?? `${source.path}:${range.startLine}`,
  })
}

/** Parse only the exact issued route shape; no absolute URL or extra query parameter is accepted. */
export function parseCodeReviewLink(href: string): ParsedCodeReviewLink | undefined {
  const question = href.indexOf("?")
  if (question < 0 || href.indexOf("?", question + 1) >= 0) return undefined
  const route = href.slice(0, question)
  const query = href.slice(question)
  const match = reviewQuery.exec(query)
  if (!match) return undefined
  if (!z.uuid().safeParse(match[1]).success) return undefined
  const parsedTask = parseTaskLink(route)
  if (!parsedTask) return undefined
  const encodedProject = route.slice(prefix.length).split("/")[0]
  if (!encodedProject || decodeProjectID(encodedProject) !== parsedTask.projectID) return undefined
  return {
    projectID: parsedTask.projectID,
    taskReference: parsedTask.reference,
    threadID: match[1]!,
    comparisonID: match[2]!,
  }
}
