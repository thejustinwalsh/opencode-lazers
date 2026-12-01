import { isTestFile } from "../../../audit/test-quality/static-reach.ts"
import { compareTests, type PairedTestChange } from "./assertions.ts"
import type { ParsedPinnedSource } from "./source.ts"
import { makeFact, provenance, sourceLocation } from "./facts.ts"
import type { TestCommentCoverageGap, TestCommentFact } from "./contract.ts"

function factForChange(
  change: PairedTestChange,
  base: ParsedPinnedSource,
  head: ParsedPinnedSource,
): TestCommentFact {
  const baseTest = change.base
  const headTest = change.head
  const baseCounts = baseTest.assertions.length
  const headCounts = headTest.assertions.length
  const data = {
    testID: headTest.testID,
    baseMatcher:
      change.rule === "strict-assertion-loosened" || change.rule === "expected-value-widened"
        ? change.baseAssertion.form
        : null,
    headMatcher:
      change.rule === "strict-assertion-loosened" || change.rule === "expected-value-widened"
        ? change.headAssertion.form
        : null,
    baseAssertionCount: baseCounts,
    headAssertionCount: headCounts,
  }
  if (change.rule === "test-skipped") {
    return makeFact({
      kind: "weakened-assertion",
      rule: change.rule,
      subject: sourceLocation(head, headTest.span),
      related: [sourceLocation(base, baseTest.span)],
      provenance: provenance(head),
      data,
    })
  }
  if (change.rule === "assertion-removed") {
    return makeFact({
      kind: "weakened-assertion",
      rule: change.rule,
      subject: sourceLocation(base, change.assertion.span),
      related: [sourceLocation(head, headTest.span)],
      provenance: provenance(base),
      data,
    })
  }
  return makeFact({
    kind: "weakened-assertion",
    rule: change.rule,
    subject: sourceLocation(head, change.headAssertion.span),
    related: [sourceLocation(base, change.baseAssertion.span)],
    provenance: provenance(head),
    data,
  })
}

export function assertionFacts(
  base: ParsedPinnedSource,
  head: ParsedPinnedSource,
): { facts: TestCommentFact[]; gaps: TestCommentCoverageGap[] } {
  if (!isTestFile(head.identity.path) && !isTestFile(base.identity.path))
    return { facts: [], gaps: [] }
  const comparison = compareTests(base.lexed.tokens, base.text, head.lexed.tokens, head.text)
  const gaps: TestCommentCoverageGap[] = [
    ...comparison.ambiguousKeys.map(() => ({
      side: null,
      path: head.identity.path,
      reason: "ambiguous-test-identity" as const,
    })),
    ...(comparison.unsupportedSyntax
      ? [
          {
            side: null,
            path: head.identity.path,
            reason: "unsupported-test-syntax" as const,
          },
        ]
      : []),
    ...(comparison.exceededLimit
      ? [
          {
            side: null,
            path: head.identity.path,
            reason: "analysis-limit-exceeded" as const,
          },
        ]
      : []),
  ]
  return {
    facts: comparison.changes.map((change) => factForChange(change, base, head)),
    gaps,
  }
}
