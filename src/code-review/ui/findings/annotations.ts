import type { DiffLineAnnotation } from "@pierre/diffs"
import type { ReviewFinding } from "../../findings/contract.ts"
import type { ReviewSectionAnnotation } from "../sections/annotations.ts"

export type FindingAnnotation = { finding: ReviewFinding }
export type ReviewAnnotation = ReviewSectionAnnotation | FindingAnnotation

export function findingAnnotations(
  facts: readonly ReviewFinding[],
): DiffLineAnnotation<ReviewAnnotation>[] {
  return facts.flatMap((finding) => {
    const { source, range } = finding.location
    if (!range || (source.side !== "base" && source.side !== "head")) return []
    return [
      {
        side: source.side === "base" ? "deletions" : "additions",
        lineNumber: range.startLine,
        estimatedHeight: 24,
        metadata: { finding },
      },
    ]
  })
}
