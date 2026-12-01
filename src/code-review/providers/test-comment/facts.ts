import { createHash } from "node:crypto"
import {
  TEST_COMMENT_PROVIDER_VERSION,
  TEST_COMMENT_TOOL,
  TestCommentFactSchema,
  type TestCommentFact,
} from "./contract.ts"
import { fullSourceRange, sourceRange } from "./lexer.ts"
import type { SourceSpan } from "./assertions.ts"
import type { PinnedTextSource } from "./source.ts"

type TestCommentFactDraft = {
  [Kind in TestCommentFact["kind"]]: Omit<Extract<TestCommentFact, { kind: Kind }>, "id">
}[TestCommentFact["kind"]]

export function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

export function sourceLocation(source: PinnedTextSource, span?: SourceSpan) {
  return {
    side: source.identity.side,
    path: source.identity.path,
    range: span ? sourceRange(source.text, span.start, span.end) : fullSourceRange(source.text),
  } as const
}

export function provenance(source: PinnedTextSource) {
  return {
    tool: TEST_COMMENT_TOOL,
    version: TEST_COMMENT_PROVIDER_VERSION,
    comparisonID: source.identity.comparisonID,
    source: source.identity,
    sourceHash: source.sourceHash,
  } as const
}

export function makeFact(draft: TestCommentFactDraft): TestCommentFact {
  const id = hashText(JSON.stringify(draft))
  return TestCommentFactSchema.parse({ ...draft, id })
}
