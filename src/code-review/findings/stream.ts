import { defineHostSource } from "../../streams/host-source.ts"
import {
  CODE_REVIEW_SOURCES,
  codeReviewFindingsColumns,
  type CodeReviewFindingsRequest,
} from "../../streams/sources/code-review-ref.ts"
import { ReviewFindingsInputSchema } from "./contract.ts"
import type { ReviewFindingsReader } from "./read.ts"

export type FindingsHostRuntime = { reviewFindings: ReviewFindingsReader }

/** One window is one bounded read of the exact selected comparison and findings cursor. */
export const codeReviewFindingsSource = defineHostSource({
  name: CODE_REVIEW_SOURCES.findings,
  key: ["comparison_id"],
  columns: codeReviewFindingsColumns,
  async authorize(input: CodeReviewFindingsRequest, context) {
    const request = ReviewFindingsInputSchema.parse(input)
    if (!context.assertAction) throw new Error("Code review scope is unavailable")
    await context.assertAction(request.sessionID, "read", [context.projectDirectory])
    return request
  },
  open(request: CodeReviewFindingsRequest, runtime: FindingsHostRuntime, { window }) {
    if (window !== 1) throw new Error("Findings streams read one pinned page at a time")
    return {
      async page({ from, signal }) {
        if (typeof from === "object")
          return { rows: [], start: "start", end: "end", before: false, after: false }
        const result = await runtime.reviewFindings.read(request, signal)
        return {
          rows: [[result.comparisonID, result]],
          start: "start",
          end: "end",
          before: false,
          after: false,
        }
      },
      watch: () => () => {},
    }
  },
})
