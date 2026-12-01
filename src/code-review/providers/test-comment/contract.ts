import { z } from "zod"
import { CodeReviewSourceIdentitySchema } from "../../source-contract.ts"

const Hash = z.string().regex(/^[0-9a-f]{64}$/)

export const TestCommentSourceIdentitySchema = CodeReviewSourceIdentitySchema.extend({
  side: z.enum(["base", "head"]),
})
export type TestCommentSourceIdentity = z.infer<typeof TestCommentSourceIdentitySchema>

export const TEST_COMMENT_PROVIDER_VERSION = 1
export const TEST_COMMENT_TOOL = "lazers-test-comment"
export const TEST_COMMENT_MAX_FILES = 50
export const TEST_COMMENT_MAX_SOURCE_BYTES = 1_000_000
export const TEST_COMMENT_MAX_SOURCE_LINES = 20_000
export const TEST_COMMENT_MAX_READS = 200
export const TEST_COMMENT_MAX_TOTAL_SOURCE_BYTES = 5_000_000

export const TestCommentRangeSchema = z.strictObject({
  startLine: z.int().positive(),
  startCol: z.int().nonnegative(),
  endLine: z.int().positive(),
  endCol: z.int().nonnegative(),
})
export type TestCommentRange = z.infer<typeof TestCommentRangeSchema>

export const TestCommentLineRangeSchema = z.strictObject({
  startLine: z.literal(1),
  endLine: z.literal(TEST_COMMENT_MAX_SOURCE_LINES),
})
export type TestCommentLineRange = z.infer<typeof TestCommentLineRangeSchema>

export const TestCommentSourcePairSchema = z
  .strictObject({
    base: TestCommentSourceIdentitySchema.nullable(),
    head: TestCommentSourceIdentitySchema.nullable(),
  })
  .refine((pair) => pair.base !== null || pair.head !== null)
export type TestCommentSourcePair = z.infer<typeof TestCommentSourcePairSchema>

export const TestCommentPairedTestSchema = z.strictObject({
  source: TestCommentSourcePairSchema,
  test: TestCommentSourcePairSchema,
})
export type TestCommentPairedTest = z.infer<typeof TestCommentPairedTestSchema>

export const TestCommentInputSchema = z.strictObject({
  comparisonID: Hash,
  files: z.array(TestCommentSourcePairSchema).max(TEST_COMMENT_MAX_FILES),
  pairedTests: z.array(TestCommentPairedTestSchema).max(TEST_COMMENT_MAX_FILES),
})
export type TestCommentInput = z.infer<typeof TestCommentInputSchema>

export type TestCommentReadRequest = {
  source: TestCommentSourceIdentity
  range: TestCommentLineRange
  maxBytes: typeof TEST_COMMENT_MAX_SOURCE_BYTES
}

export type TestCommentReadResult = {
  source: TestCommentSourceIdentity
  range: {
    startLine: number
    endLine: number
  }
  text: string
  complete: boolean
}

export interface PinnedBoundedReader {
  read(request: TestCommentReadRequest, signal: AbortSignal): Promise<TestCommentReadResult>
}

const TestCommentLocationSchema = z.strictObject({
  side: z.enum(["base", "head"]),
  path: z.string().min(1).max(4096),
  range: TestCommentRangeSchema,
})

const ProvenanceSchema = z.strictObject({
  tool: z.literal(TEST_COMMENT_TOOL),
  version: z.literal(TEST_COMMENT_PROVIDER_VERSION),
  comparisonID: Hash,
  source: CodeReviewSourceIdentitySchema,
  sourceHash: Hash,
})

const CommonFactSchema = {
  id: Hash,
  subject: TestCommentLocationSchema,
  related: z.array(TestCommentLocationSchema).max(4),
  provenance: ProvenanceSchema,
}

export const TestCommentFactSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...CommonFactSchema,
    kind: z.literal("paired-test"),
    rule: z.enum([
      "paired-test-untouched",
      "paired-test-changed",
      "paired-test-added",
      "paired-test-removed",
    ]),
    data: z.strictObject({
      status: z.enum(["unchanged", "changed", "added", "removed"]),
      sourcePath: z.string().min(1).max(4096),
      testPath: z.string().min(1).max(4096),
      testID: Hash,
    }),
  }),
  z.strictObject({
    ...CommonFactSchema,
    kind: z.literal("weakened-assertion"),
    rule: z.enum([
      "test-skipped",
      "strict-assertion-loosened",
      "expected-value-widened",
      "assertion-removed",
    ]),
    data: z.strictObject({
      testID: Hash,
      baseMatcher: z.string().max(80).nullable(),
      headMatcher: z.string().max(80).nullable(),
      baseAssertionCount: z.int().nonnegative(),
      headAssertionCount: z.int().nonnegative(),
    }),
  }),
  z.strictObject({
    ...CommonFactSchema,
    kind: z.literal("comment-observation"),
    rule: z.enum(["doc-restates-signature", "commented-out-code"]),
    data: z.strictObject({
      commentKind: z.enum(["documentation", "ordinary"]),
      targetName: z.string().min(1).max(200).optional(),
      statementCount: z.int().positive().optional(),
    }),
  }),
])
export type TestCommentFact = z.infer<typeof TestCommentFactSchema>

export const TestCommentCoverageGapSchema = z.strictObject({
  side: z.enum(["base", "head"]).nullable(),
  path: z.string().min(1).max(4096).nullable(),
  reason: z.enum([
    "empty-selection",
    "reader-failed",
    "reader-identity-mismatch",
    "reader-range-invalid",
    "source-truncated",
    "source-limit-exceeded",
    "unsupported-language",
    "unsupported-test-syntax",
    "parser-unavailable",
    "syntax-error",
    "analysis-limit-exceeded",
    "ambiguous-test-identity",
  ]),
})
export type TestCommentCoverageGap = z.infer<typeof TestCommentCoverageGapSchema>

export const TestCommentCoverageSchema = z.strictObject({
  status: z.enum(["complete", "partial", "unavailable"]),
  requestedSources: z.int().nonnegative(),
  readSources: z.int().nonnegative(),
  parsedSources: z.int().nonnegative(),
  gaps: z.array(TestCommentCoverageGapSchema).max(TEST_COMMENT_MAX_READS * 3),
})
export type TestCommentCoverage = z.infer<typeof TestCommentCoverageSchema>

export const TestCommentResultSchema = z.strictObject({
  comparisonID: Hash,
  producerVersion: z.string().min(1).max(256),
  resultID: Hash,
  facts: z.array(TestCommentFactSchema).max(10_000),
  coverage: TestCommentCoverageSchema,
})
export type TestCommentResult = z.infer<typeof TestCommentResultSchema>

export function sourcePairIdentityKey(pair: TestCommentSourcePair): string {
  return `${pair.base ? JSON.stringify(pair.base) : "-"}\n${pair.head ? JSON.stringify(pair.head) : "-"}`
}
