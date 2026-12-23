import { CodeReviewRelativePathSchema } from "../code-review/source-contract.ts"
import type { CodeReviewMode, CodeReviewSide } from "../code-review/source-contract.ts"
/** The comparison request a link reopens. Live snapshots resolve to the current snapshot. */
export type ReviewRequest = {
  mode: CodeReviewMode
  attemptID?: string
  baseAttemptID?: string
  headAttemptID?: string
  baseComparisonID?: string
  headComparisonID?: string
  comparisonID?: string
  planID?: string
}

export type TaskReviewLink = {
  threadID?: string
  comparisonID?: string
  request?: ReviewRequest
  path?: string
  side?: CodeReviewSide
  startLine?: number
  endLine?: number
}

export function reviewOpenRequest(target: {
  projectDirectory: string
  taskID: string
  review: TaskReviewLink
}) {
  const { review } = target
  return {
    projectDirectory: target.projectDirectory,
    taskID: target.taskID,
    request: review.request ?? { mode: "attempt", comparisonID: review.comparisonID },
    ...(review.comparisonID ? { comparisonID: review.comparisonID } : {}),
    ...(review.threadID ? { threadID: review.threadID } : {}),
    ...(review.path ? { path: review.path } : {}),
    ...(review.side ? { side: review.side } : {}),
    ...(review.startLine !== undefined ? { startLine: review.startLine } : {}),
    ...(review.endLine !== undefined ? { endLine: review.endLine } : {}),
    pinned: true as const,
  }
}

const taskReviewRoute =
  /^review=([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})&comparison=([0-9a-f]{64})$/
const reviewModes = new Set<CodeReviewMode>(["task", "attempt", "since", "live", "plan"])
const reviewSides = new Set<CodeReviewSide>(["base", "head", "staged", "unstaged", "untracked"])
const reviewUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const comparisonID = /^[0-9a-f]{64}$/
const legacyKeys = new Set(["m", "a", "ba", "ha", "bc", "hc", "cc", "pl", "c", "p", "s", "l"])

export function parseTaskReviewRoute(query: string): TaskReviewLink | undefined {
  const match = taskReviewRoute.exec(query)
  return match ? { threadID: match[1]!, comparisonID: match[2]! } : undefined
}

export function parseLegacyReviewRoute(query: string): TaskReviewLink | undefined {
  const params = new URLSearchParams(query)
  if (!hasOnlyUniqueLegacyKeys(params)) return undefined
  const request = parseLegacyRequest(params)
  if (!request) return undefined
  const location = parseLegacyLocation(params)
  return location ? { request, ...location } : undefined
}

function hasOnlyUniqueLegacyKeys(params: URLSearchParams) {
  const seen = new Set<string>()
  for (const [key] of params) {
    if (!legacyKeys.has(key) || seen.has(key)) return false
    seen.add(key)
  }
  return true
}

function parseLegacyRequest(params: URLSearchParams): ReviewRequest | undefined {
  const mode = params.get("m") as CodeReviewMode | null
  if (!mode || !reviewModes.has(mode)) return undefined
  const request: ReviewRequest = { mode }
  if (!addLegacyUUIDs(params, request) || !addLegacyComparisons(params, request)) return undefined
  return request
}

function addLegacyUUIDs(params: URLSearchParams, request: ReviewRequest) {
  const entries = [
    ["a", "attemptID"],
    ["ba", "baseAttemptID"],
    ["ha", "headAttemptID"],
    ["pl", "planID"],
  ] as const
  for (const [key, property] of entries) {
    const value = params.get(key)
    if (value === null) continue
    if (!reviewUUID.test(value)) return false
    request[property] = value
  }
  return true
}

function addLegacyComparisons(params: URLSearchParams, request: ReviewRequest) {
  const entries = [
    ["bc", "baseComparisonID"],
    ["hc", "headComparisonID"],
    ["cc", "comparisonID"],
  ] as const
  for (const [key, property] of entries) {
    const value = params.get(key)
    if (value === null) continue
    if (!comparisonID.test(value)) return false
    request[property] = value
  }
  return true
}

function parseLegacyLocation(
  params: URLSearchParams,
): Omit<TaskReviewLink, "request" | "threadID"> | undefined {
  const comparison = legacyComparison(params.get("c"))
  const path = legacyPath(params.get("p"))
  const side = legacySideField(params)
  const lines = legacyLineField(params)
  if (!comparison.valid || !path.valid || !side.valid || !lines.valid) return undefined
  return {
    ...(comparison.value ? { comparisonID: comparison.value } : {}),
    ...(path.value ? { path: path.value } : {}),
    ...(side.value ? { side: side.value } : {}),
    ...(lines.value ?? {}),
  }
}

type ParsedOptional<T> = { valid: true; value?: T } | { valid: false }

function legacyComparison(value: string | null): ParsedOptional<string> {
  if (value !== null && !comparisonID.test(value)) return { valid: false }
  return { valid: true, ...(value !== null ? { value } : {}) }
}

function legacyPath(value: string | null): ParsedOptional<string> {
  if (value !== null && !CodeReviewRelativePathSchema.safeParse(value).success)
    return { valid: false }
  return { valid: true, ...(value !== null ? { value } : {}) }
}

function legacySideField(params: URLSearchParams): ParsedOptional<CodeReviewSide> {
  const value = params.get("s")
  const side = parseLegacySide(value)
  if (value !== null && !side) return { valid: false }
  return { valid: true, ...(side ? { value: side } : {}) }
}

function legacyLineField(
  params: URLSearchParams,
): ParsedOptional<{ startLine: number; endLine: number }> {
  const value = params.get("l")
  const lines = parseLegacyLines(value)
  if (value !== null && !lines) return { valid: false }
  return { valid: true, ...(lines ? { value: lines } : {}) }
}

function parseLegacySide(value: string | null): CodeReviewSide | undefined {
  return value && reviewSides.has(value as CodeReviewSide) ? (value as CodeReviewSide) : undefined
}

function parseLegacyLines(value: string | null) {
  if (value === null) return undefined
  const match = /^(\d+)-(\d+)$/.exec(value)
  if (!match) return undefined
  const startLine = Number(match[1])
  const endLine = Number(match[2])
  return Number.isSafeInteger(startLine) &&
    Number.isSafeInteger(endLine) &&
    startLine >= 1 &&
    endLine >= startLine
    ? { startLine, endLine }
    : undefined
}
