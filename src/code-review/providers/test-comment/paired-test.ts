import {
  sourcePairIdentityKey,
  type TestCommentPairedTest,
  type TestCommentSourcePair,
} from "./contract.ts"
import { hashText, makeFact, provenance, sourceLocation } from "./facts.ts"
import { pinnedSourceKey } from "./source.ts"
import type { PinnedTextSource } from "./source.ts"
import type { TestCommentFact } from "./contract.ts"

function sourceFor(
  pair: TestCommentSourcePair,
  side: "base" | "head",
  sources: ReadonlyMap<string, PinnedTextSource>,
): PinnedTextSource | undefined {
  const identity = pair[side]
  return identity ? sources.get(pinnedSourceKey(identity)) : undefined
}

function sourcePairChanged(
  pair: TestCommentSourcePair,
  sources: ReadonlyMap<string, PinnedTextSource>,
): boolean | undefined {
  const base = sourceFor(pair, "base", sources)
  const head = sourceFor(pair, "head", sources)
  if ((pair.base && !base) || (pair.head && !head)) return undefined
  if (!pair.base || !pair.head) return true
  return pair.base.path !== pair.head.path || base!.text !== head!.text
}

function testStatus(
  pair: TestCommentSourcePair,
  sources: ReadonlyMap<string, PinnedTextSource>,
): "unchanged" | "changed" | "added" | "removed" | undefined {
  const base = sourceFor(pair, "base", sources)
  const head = sourceFor(pair, "head", sources)
  if ((pair.base && !base) || (pair.head && !head)) return undefined
  if (!pair.base) return "added"
  if (!pair.head) return "removed"
  return pair.base.path === pair.head.path && base!.text === head!.text ? "unchanged" : "changed"
}

function pairedTestFact(
  pair: TestCommentPairedTest,
  sources: ReadonlyMap<string, PinnedTextSource>,
): TestCommentFact | undefined {
  if (sourcePairChanged(pair.source, sources) !== true) return undefined
  const status = testStatus(pair.test, sources)
  if (!status) return undefined
  const subjectSource = sourceFor(pair.test, "head", sources) ?? sourceFor(pair.test, "base", sources)
  const sourceHead = sourceFor(pair.source, "head", sources)
  const sourceBase = sourceFor(pair.source, "base", sources)
  const sourcePath = sourceHead?.identity.path ?? sourceBase?.identity.path
  if (!subjectSource || !sourcePath) return undefined
  return makePairedTestFact(pair, status, subjectSource, sourceHead, sourceBase, sourcePath)
}

function makePairedTestFact(
  pair: TestCommentPairedTest,
  status: "unchanged" | "changed" | "added" | "removed",
  subjectSource: PinnedTextSource,
  sourceHead: PinnedTextSource | undefined,
  sourceBase: PinnedTextSource | undefined,
  sourcePath: string,
): TestCommentFact {
  const rule = {
    unchanged: "paired-test-untouched",
    changed: "paired-test-changed",
    added: "paired-test-added",
    removed: "paired-test-removed",
  }[status] as
    | "paired-test-untouched"
    | "paired-test-changed"
    | "paired-test-added"
    | "paired-test-removed"
  const related = [
    ...(sourceHead ? [sourceLocation(sourceHead)] : []),
    ...(sourceBase ? [sourceLocation(sourceBase)] : []),
  ]
  const testID = hashText(
    `${sourcePairIdentityKey(pair.source)}\n${sourcePairIdentityKey(pair.test)}`,
  )
  return makeFact({
    kind: "paired-test",
    rule,
    subject: sourceLocation(subjectSource),
    related,
    provenance: provenance(subjectSource),
    data: {
      status,
      sourcePath,
      testPath: subjectSource.identity.path,
      testID,
    },
  })
}

export function pairedTestFacts(
  pairs: readonly TestCommentPairedTest[],
  sources: ReadonlyMap<string, PinnedTextSource>,
): TestCommentFact[] {
  const unique = new Map<string, TestCommentPairedTest>()
  for (const pair of pairs) {
    const key = `${sourcePairIdentityKey(pair.source)}\n${sourcePairIdentityKey(pair.test)}`
    unique.set(key, pair)
  }
  const facts: TestCommentFact[] = []
  for (const pair of [...unique.values()].sort((left, right) =>
    `${sourcePairIdentityKey(left.source)}\n${sourcePairIdentityKey(left.test)}`.localeCompare(
      `${sourcePairIdentityKey(right.source)}\n${sourcePairIdentityKey(right.test)}`,
    ),
  )) {
    const fact = pairedTestFact(pair, sources)
    if (fact) facts.push(fact)
  }
  return facts
}
