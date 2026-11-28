import type {
  CodeReviewComparison,
  CodeReviewComparisonIdentity,
  CodeReviewSourceIdentity,
  CodeReviewStructuralResult,
} from "../../contract.ts"
import type { StructuralDiff } from "../../structural/contract.ts"
import { DIFFTASTIC_VERSION } from "../../structural/contract.ts"
import {
  reviewFingerprint,
  sameComparisonIdentity,
  sameSourceIdentity,
  structuralSourceReference,
} from "./identity.ts"
import type { ReviewFile } from "../model/files.ts"

export type StructuralAnalysisRequest = {
  comparison: CodeReviewComparison
  file: ReviewFile
  base: CodeReviewSourceIdentity | null
  head: CodeReviewSourceIdentity | null
}

export type StructuralAnalysis = {
  comparisonID: string
  sourceID: string
  path: string
  baseSource: CodeReviewSourceIdentity | null
  headSource: CodeReviewSourceIdentity | null
  status: "ready" | "unavailable"
  reason: CodeReviewStructuralResult["reason"]
  diff: StructuralDiff | null
}

export type StructuralCall = (
  input: {
    comparisonID: string
    path: string
    previousPath?: string
    baseSide: ReviewFile["baseSide"]
    headSide: ReviewFile["headSide"]
  },
  signal: AbortSignal,
) => Promise<CodeReviewStructuralResult>

const validDiffPath = (diff: StructuralDiff | null, path: string, previousPath?: string) =>
  diff !== null &&
  diff.path === path &&
  (previousPath === undefined
    ? diff.previousPath === undefined
    : diff.previousPath === previousPath)

/** Keep only a structural result bound to the exact comparison and both pinned source objects. */
export async function checkedStructuralResult(
  result: CodeReviewStructuralResult,
  request: StructuralAnalysisRequest,
): Promise<StructuralAnalysis | undefined> {
  const identity: CodeReviewComparisonIdentity = request.comparison.identity
  const previousPath =
    request.base && request.base.path !== request.file.path ? request.base.path : undefined
  const sourceID = await awaitSourceID(request)
  if (
    !sourceID ||
    result.sourceID !== sourceID ||
    !sameComparisonIdentity(result.comparison, identity) ||
    !sameSourceIdentity(result.baseSource, request.base) ||
    !sameSourceIdentity(result.headSource, request.head) ||
    (result.status === "ready" && !validDiffPath(result.diff, request.file.path, previousPath)) ||
    (result.status === "unavailable" && result.diff !== null)
  )
    return undefined

  return {
    comparisonID: result.comparison.comparisonID,
    sourceID: result.sourceID,
    path: request.file.path,
    baseSource: result.baseSource,
    headSource: result.headSource,
    status: result.status,
    reason: result.reason,
    diff: result.diff,
  }
}

async function awaitSourceID(request: StructuralAnalysisRequest) {
  return reviewFingerprint({
    comparison: request.comparison.identity,
    engineVersion: DIFFTASTIC_VERSION,
    base: structuralSourceReference(request.file.baseInventory, request.base),
    head: structuralSourceReference(request.file.headInventory, request.head),
  })
}

export function structuralAnalysisSource(call: StructuralCall) {
  return async (
    request: StructuralAnalysisRequest,
    signal: AbortSignal,
  ): Promise<StructuralAnalysis | undefined> => {
    const previousPath =
      request.base && request.base.path !== request.file.path ? request.base.path : undefined
    const result = await call(
      {
        comparisonID: request.comparison.identity.comparisonID,
        path: request.file.path,
        ...(previousPath ? { previousPath } : {}),
        baseSide: request.file.baseSide,
        headSide: request.file.headSide,
      },
      signal,
    )
    signal.throwIfAborted()
    return checkedStructuralResult(result, request)
  }
}
