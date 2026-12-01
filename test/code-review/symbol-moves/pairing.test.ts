import { expect, test } from "bun:test"
import { crossFileMoves } from "../../../src/code-review/symbols/cross-file-moves.ts"
import { takeRenamedPairs, type ExactPairs } from "../../../src/code-review/symbols/pairing.ts"
import type { InternalSymbolFact } from "../../../src/code-review/symbols/worker-protocol.ts"

function hash(value: number): string {
  return value.toString(16).padStart(64, "0")
}

function symbolFact(name: string, id: number, shape: number): InternalSymbolFact {
  return {
    symbol: {
      id: hash(id),
      name,
      qualifiedName: name,
      kind: "function",
      range: { startLine: 1, startCol: 0, endLine: 1, endCol: 1 },
      signature: null,
      parent: null,
      contentHash: hash(id + 10_000),
      textHash: hash(id + 20_000),
    },
    occurrence: id,
    ownHash: hash(id + 30_000),
    shapeHash: hash(shape),
    signatureHash: null,
    ownTextHash: hash(id + 40_000),
  }
}

function unmatched(
  remainingBases: InternalSymbolFact[],
  remainingHeads: InternalSymbolFact[],
): ExactPairs {
  return { exact: [], remainingBases, remainingHeads }
}

test("automatic rename matching keeps ambiguous shapes unmatched", () => {
  const baseA = symbolFact("beforeA", 1, 100)
  const baseB = symbolFact("beforeB", 2, 100)
  const head = symbolFact("after", 3, 100)
  const ambiguousBases = unmatched([baseA, baseB], [head])
  expect(takeRenamedPairs(ambiguousBases)).toEqual([])
  expect(ambiguousBases.remainingBases).toEqual([baseA, baseB])
  expect(ambiguousBases.remainingHeads).toEqual([head])

  const base = symbolFact("before", 4, 200)
  const headA = symbolFact("afterA", 5, 200)
  const headB = symbolFact("afterB", 6, 200)
  const ambiguousHeads = unmatched([base], [headA, headB])
  expect(takeRenamedPairs(ambiguousHeads)).toEqual([])
  expect(ambiguousHeads.remainingBases).toEqual([base])
  expect(ambiguousHeads.remainingHeads).toEqual([headA, headB])
})

test("large unmatched candidate file completes with no move pairs", () => {
  const count = 1_000
  const base = Array.from({ length: count }, (_, index) =>
    symbolFact(`before${index}`, index + 1, index + 1),
  )
  const head = Array.from({ length: count }, (_, index) =>
    symbolFact(`after${index}`, count + index + 1, count + index + 1),
  )

  expect(
    crossFileMoves([
      {
        base: { path: "src/change.ts", facts: base },
        head: { path: "src/change.ts", facts: head },
      },
    ]),
  ).toEqual([])
})
