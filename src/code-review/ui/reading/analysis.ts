import type { CodeReviewComparison, CodeReviewSourceIdentity } from "../../contract.ts"
import { DIFFTASTIC_VERSION } from "../../structural/contract.ts"
import type { ReviewFile } from "../model/files.ts"
import {
  sameSourceIdentity,
  reviewFingerprint,
  structuralSourceReference,
} from "../adapters/identity.ts"
import type { FileAnalysis } from "../transport.ts"

/** Recheck the transport's exact comparison, inventory, side, object, and diff path before drawing. */
export async function matchingStructuralAnalysis(input: {
  comparison: CodeReviewComparison
  file: ReviewFile
  path: string
  base: CodeReviewSourceIdentity | null
  head: CodeReviewSourceIdentity | null
  analysis: FileAnalysis | undefined
}): Promise<FileAnalysis | undefined> {
  const { comparison, file, path, base, head, analysis } = input
  if (
    !analysis ||
    analysis.comparisonID !== comparison.identity.comparisonID ||
    analysis.path !== path ||
    !sameSourceIdentity(analysis.baseSource, base) ||
    !sameSourceIdentity(analysis.headSource, head)
  )
    return undefined

  const sourceID = await reviewFingerprint({
    comparison: comparison.identity,
    engineVersion: DIFFTASTIC_VERSION,
    base: structuralSourceReference(file.baseInventory, base),
    head: structuralSourceReference(file.headInventory, head),
  })
  if (sourceID !== analysis.sourceID) return undefined
  if (
    (analysis.status === "ready" &&
      (!analysis.diff ||
        analysis.diff.path !== path ||
        analysis.diff.engineVersion !== DIFFTASTIC_VERSION)) ||
    (analysis.status === "unavailable" && analysis.diff !== null)
  )
    return undefined
  return analysis
}
